/**
 * ZADS Technology Bay — Interactive 3D Component Inspection Stage.
 *
 * Dependency-injected `THREE` (zero top-level `'three'` import — the render layer stays headless
 * and boundary-clean). One WebGLRenderer (DPR capped at 2) and one shared studio scene render
 * procedural 3D models for ALL eight Technology Bay categories:
 *
 *   engineLayout · aeroSurface · recoveryMechanism · rcsArrangement
 *   thruster · fuel · metal · payloadSpace
 *
 * Component dimensions come from the live SSOT in `src/config/hardware-specs.js` (GRID_FIN_SPEC,
 * LANDING_LEG_SPEC, INTERSTAGE_SPEC, FAIRING_SPEC, ENGINE_VISUAL_SPEC, ACTUATOR_SPECS) and the
 * generic catalog record passed to `setComponent()` (fixed catalog values live in
 * `parameterSchema`). The UI layer never branches on a component id.
 *
 * Interactive controls: drag-to-orbit, wheel / pinch zoom, idle auto-spin, wireframe, blueprint
 * floor grid, deploy-demo animation (grid fin 4.55 s hinge, landing leg 4.25 s telescoping
 * A-frame, fairing clamshell split, Starship flap oscillating deflection) and camera reset.
 */

import { raoRadius } from '../models/nozzle-profile.js';
import { buildLegShell } from '../models/leg-model.js';
import { realisticModel } from '../models/realistic-models.js';
import { SIM_HZ } from '../../config/constants.js';
import {
  getHardwareSnapshot,
  ENGINE_VISUAL_SPEC,
  FAIRING_SPEC,
  GRID_FIN_SPEC,
  INTERSTAGE_SPEC,
  LANDING_LEG_SPEC,
} from '../../config/hardware-specs.js';

/** Canonical deploy-demo sweep times in seconds (ZADS-2). */
const INITIAL_ACTUATORS = getHardwareSnapshot().ACTUATOR_SPECS;
export const COMPONENT_DEPLOY_SECONDS = Object.freeze({
  gridFin: Number((1 / Math.max(INITIAL_ACTUATORS.gridFinDeploy.maxRate, 1e-3)).toFixed(2)), // 4.55 s @ 0.22/s
  landingLeg: 4.25,
  fairing: 3.2,
  aeroFlap: 2.4,
});

const BACKDROP = 0x050810;
const DEFAULT_VIEW = Object.freeze({ radius: 6, targetX: 0, targetY: 1.2, targetZ: 0 });
const PHI_MIN = 0.22;
const PHI_MAX = 1.52;
const RING_STEPS = 64;

const isNum = (value) => typeof value === 'number' && Number.isFinite(value);
const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);
const ease = (t) => (t <= 0 ? 0 : t >= 1 ? 1 : t * t * (3 - 2 * t));
const deg = (d) => (d * Math.PI) / 180;

function schemaValue(record, key) {
  const rows = Array.isArray(record?.parameterSchema) ? record.parameterSchema : [];
  const row = rows.find((item) => item && item.key === key);
  return row && isNum(row.value) ? row.value : null;
}

function labelText(record, index) {
  const rows = Array.isArray(record?.parameterSchema) ? record.parameterSchema : [];
  return String(rows[index]?.label ?? rows[index]?.key ?? '').toLowerCase();
}

function parseFrameNumber(record, labelPattern, fallback) {
  const rows = Array.isArray(record?.frame) ? record.frame : [];
  for (const row of rows) {
    if (!row || !labelPattern.test(String(row.label ?? ''))) continue;
    const match = String(row.value ?? '').match(/([0-9]+(?:\.[0-9]+)?)/);
    if (match) return Number(match[1]);
  }
  return fallback;
}

/** Compact, generic dimension summary for the viewport header (no id branching). */
export function summarizeComponentRecord(record) {
  if (!record) return '';
  const frame = Array.isArray(record.frame) ? record.frame : [];
  if (frame.length > 0) {
    return frame.slice(0, 2).map((row) => `${row.label}: ${row.value}`).join(' · ');
  }
  const schema = Array.isArray(record.parameterSchema) ? record.parameterSchema : [];
  const fixed = schema.filter((row) => row && row.value !== undefined && row.value !== null);
  if (fixed.length > 0) {
    return fixed.slice(0, 2).map((row) => `${row.label}: ${row.value}${row.unit ? ` ${row.unit}` : ''}`).join(' · ');
  }
  return record.kind ? String(record.kind) : '';
}

/**
 * Create the single-WebGL-context Technology Bay inspection stage.
 *
 * @param {object} options
 * @param {object} options.THREE                  injected Three.js namespace (required)
 * @param {HTMLCanvasElement|object|null} [options.canvas]
 * @param {boolean} [options.autoStart=true]      start the rAF loop when available
 * @param {boolean} [options.reducedMotion=false] disable idle drift / auto-spin by default
 */
export function createComponentStage({
  THREE,
  canvas = null,
  autoStart = true,
  reducedMotion = false,
  theme = {},
} = {}) {
  if (!THREE) throw new TypeError('createComponentStage: THREE must be injected');
  if (!THREE.Group || !THREE.Mesh || !THREE.Scene) {
    throw new TypeError('createComponentStage: the injected THREE is missing Group/Mesh/Scene');
  }

  const doubleSide = THREE.DoubleSide !== undefined ? { side: THREE.DoubleSide } : {};

  /* ── renderer / scene / camera / studio lights ────────────────────────── */

  let width = isNum(canvas?.clientWidth) && canvas.clientWidth > 0
    ? canvas.clientWidth
    : (isNum(globalThis.innerWidth) ? Math.min(globalThis.innerWidth, 900) : 800);
  let height = isNum(canvas?.clientHeight) && canvas.clientHeight > 0
    ? canvas.clientHeight
    : (isNum(globalThis.innerHeight) ? Math.max(320, Math.min(globalThis.innerHeight * 0.55, 560)) : 480);

  let renderer = null;
  if (typeof THREE.WebGLRenderer === 'function') {
    try {
      renderer = new THREE.WebGLRenderer({
        canvas: canvas ?? undefined,
        antialias: true,
        alpha: false,
        powerPreference: 'high-performance',
      });
      const dpr = isNum(globalThis.devicePixelRatio) ? globalThis.devicePixelRatio : 1;
      renderer.setPixelRatio(Math.min(Math.max(dpr, 1), 2));
      renderer.setSize(width, height, false);
      if (renderer.shadowMap) renderer.shadowMap.enabled = false;
      if (THREE.ACESFilmicToneMapping !== undefined) renderer.toneMapping = THREE.ACESFilmicToneMapping;
      if ('toneMappingExposure' in renderer) renderer.toneMappingExposure = 1.15;
      if (THREE.SRGBColorSpace !== undefined && 'outputColorSpace' in renderer) {
        renderer.outputColorSpace = THREE.SRGBColorSpace;
      }
    } catch {
      renderer = null;
    }
  }

  const scene = new THREE.Scene();
  scene.background = new THREE.Color(theme.backdrop ?? BACKDROP);
  if (THREE.Fog) scene.fog = new THREE.Fog(theme.backdrop ?? BACKDROP, 34, 120);

  const camera = new THREE.PerspectiveCamera(38, width / Math.max(1, height), 0.05, 800);

  scene.add(new THREE.HemisphereLight(0x9ec8ff, 0x080c14, 1.05));
  const keyLight = new THREE.DirectionalLight(0xfff1dc, 2.75);
  keyLight.position.set(18, 26, 22);
  scene.add(keyLight);
  const fillLight = new THREE.DirectionalLight(0x74c9ff, 1.65);
  fillLight.position.set(-22, 12, 16);
  scene.add(fillLight);
  const rimLight = new THREE.DirectionalLight(0x9aa8ff, 1.15);
  rimLight.position.set(0, 16, -26);
  scene.add(rimLight);
  const warmRim = new THREE.DirectionalLight(0xffb37a, 0.85);
  warmRim.position.set(16, 4, -15);
  scene.add(warmRim);

  /* ── shared blueprint floor + turntable ───────────────────────────────── */

  const sharedGeometries = new Set();
  const sharedMaterials = new Set();
  const makeSharedMat = (options) => {
    const material = new THREE.MeshStandardMaterial(options);
    sharedMaterials.add(material);
    return material;
  };
  const makeSharedBasic = (options) => {
    const material = new THREE.MeshBasicMaterial(options);
    sharedMaterials.add(material);
    return material;
  };

  const floorDiscGeometry = new THREE.CircleGeometry(46, 64);
  if (floorDiscGeometry.rotateX) floorDiscGeometry.rotateX(-Math.PI / 2);
  sharedGeometries.add(floorDiscGeometry);
  const floorDisc = new THREE.Mesh(
    floorDiscGeometry,
    makeSharedMat({ color: theme.floor ?? 0x070c15, roughness: 0.94, metalness: 0.08 }),
  );
  floorDisc.position.y = -0.02;
  floorDisc.name = 'component-studio-floor';
  scene.add(floorDisc);

  const gridGroup = new THREE.Group();
  gridGroup.name = 'blueprint-floor-grid';
  scene.add(gridGroup);

  const addCircleLine = (radius, color, opacity, y = 0.004) => {
    if (!THREE.BufferGeometry || !THREE.Float32BufferAttribute || !THREE.Line || !THREE.LineBasicMaterial) return;
    const positions = new Float32Array((RING_STEPS + 1) * 3);
    for (let i = 0; i <= RING_STEPS; i += 1) {
      const a = (Math.PI * 2 * i) / RING_STEPS;
      positions[i * 3] = Math.cos(a) * radius;
      positions[i * 3 + 1] = y;
      positions[i * 3 + 2] = Math.sin(a) * radius;
    }
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
    sharedGeometries.add(geometry);
    const material = new THREE.LineBasicMaterial({ color, transparent: true, opacity });
    sharedMaterials.add(material);
    const line = new THREE.Line(geometry, material);
    line.name = 'blueprint-ring';
    gridGroup.add(line);
  };
  const addRadialLine = (angle, color, opacity, y = 0.004) => {
    if (!THREE.BufferGeometry || !THREE.Float32BufferAttribute || !THREE.Line || !THREE.LineBasicMaterial) return;
    const positions = new Float32Array([0, y, 0, Math.cos(angle) * 28, y, Math.sin(angle) * 28]);
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
    sharedGeometries.add(geometry);
    const material = new THREE.LineBasicMaterial({ color, transparent: true, opacity });
    sharedMaterials.add(material);
    const line = new THREE.Line(geometry, material);
    line.name = 'blueprint-radial';
    gridGroup.add(line);
  };
  for (const radius of [1.5, 3, 4.5, 6, 8, 10.5, 13.5, 17, 21, 26]) addCircleLine(radius, 0x35d6ff, radius <= 6 ? 0.28 : 0.16);
  for (let k = 0; k < 12; k += 1) addRadialLine((k * Math.PI * 2) / 12, 0x35d6ff, k % 3 === 0 ? 0.18 : 0.09);

  const turntable = new THREE.Group();
  turntable.name = 'component-turntable';
  scene.add(turntable);

  /* ── model resource tracking + primitive helpers ──────────────────────── */

  let modelGeometries = new Set();
  let modelMaterials = new Set();

  const trackGeo = (geometry) => { modelGeometries.add(geometry); return geometry; };
  const trackMat = (material) => { modelMaterials.add(material); return material; };
  const mat = (options) => trackMat(new THREE.MeshStandardMaterial(options));
  const basic = (options) => trackMat(new THREE.MeshBasicMaterial(options));

  const addMesh = (parent, geometry, material, x = 0, y = 0, z = 0, name = '', rot = null) => {
    trackGeo(geometry);
    const mesh = new THREE.Mesh(geometry, material);
    mesh.position.set(x, y, z);
    if (rot) {
      if (rot.x) mesh.rotation.x = rot.x;
      if (rot.y) mesh.rotation.y = rot.y;
      if (rot.z) mesh.rotation.z = rot.z;
    }
    if (name) mesh.name = name;
    parent.add(mesh);
    return mesh;
  };
  const box = (parent, w, h, d, material, x = 0, y = 0, z = 0, name = '', rot = null) => (
    addMesh(parent, new THREE.BoxGeometry(w, h, d), material, x, y, z, name, rot)
  );
  const cyl = (parent, rt, rb, h, seg, material, x = 0, y = 0, z = 0, name = '', opts = {}) => (
    addMesh(
      parent,
      new THREE.CylinderGeometry(rt, rb, h, seg, 1, Boolean(opts.openEnded), opts.thetaStart, opts.thetaLength),
      material, x, y, z, name, opts.rot ?? null,
    )
  );
  const sph = (parent, r, material, x = 0, y = 0, z = 0, name = '', ws = 24, hs = 16) => (
    addMesh(parent, new THREE.SphereGeometry(r, ws, hs), material, x, y, z, name)
  );
  const lathe = (parent, profile, seg, material, x = 0, y = 0, z = 0, name = '', phiStart = 0, phiLength = Math.PI * 2) => {
    const points = profile.map(([r, py]) => new THREE.Vector2(r, py));
    return addMesh(parent, new THREE.LatheGeometry(points, seg, phiStart, phiLength), material, x, y, z, name);
  };
  const zeroVec = () => new THREE.Vector3(0, 1, 0);

  const alignSegment = (mesh, x1, y1, z1, x2, y2, z2) => {
    const dx = x2 - x1;
    const dy = y2 - y1;
    const dz = z2 - z1;
    const len = Math.hypot(dx, dy, dz);
    if (len < 1e-5) return mesh;
    mesh.position.set((x1 + x2) / 2, (y1 + y2) / 2, (z1 + z2) / 2);
    mesh.scale.y = len;
    if (mesh.quaternion?.setFromUnitVectors && THREE.Vector3) {
      mesh.quaternion.setFromUnitVectors(zeroVec(), new THREE.Vector3(dx / len, dy / len, dz / len));
    } else if (mesh.rotation) {
      mesh.rotation.z = -Math.atan2(dx, dy);
      mesh.rotation.x = Math.atan2(dz, Math.hypot(dx, dy));
    }
    return mesh;
  };
  const segment = (parent, x1, y1, z1, x2, y2, z2, thickness, material, name = '') => {
    const mesh = addMesh(parent, new THREE.BoxGeometry(thickness, 1, thickness), material, 0, 0, 0, name);
    return alignSegment(mesh, x1, y1, z1, x2, y2, z2);
  };
  const rotatedBar = (parent, x1, y1, x2, y2, z, thickness, depth, material, name = '') => {
    const dx = x2 - x1;
    const dy = y2 - y1;
    const len = Math.hypot(dx, dy);
    if (len < 1e-5) return null;
    return box(parent, len, thickness, depth, material, (x1 + x2) / 2, (y1 + y2) / 2, z, name, {
      z: Math.atan2(dy, dx),
    });
  };

  /** Flat-shaded extruded convex polygon in XY (CCW) with thickness along Z. */
  const prismGeometry = (points, thickness) => {
    const zf = thickness / 2;
    const zb = -thickness / 2;
    const tris = [];
    const push = (a, b, c) => tris.push(a, b, c);
    const n = points.length;
    for (let i = 1; i < n - 1; i += 1) {
      push([points[0][0], points[0][1], zf], [points[i][0], points[i][1], zf], [points[i + 1][0], points[i + 1][1], zf]);
      push([points[0][0], points[0][1], zb], [points[i + 1][0], points[i + 1][1], zb], [points[i][0], points[i][1], zb]);
    }
    for (let i = 0; i < n; i += 1) {
      const a = points[i];
      const b = points[(i + 1) % n];
      push([a[0], a[1], zf], [a[0], a[1], zb], [b[0], b[1], zb]);
      push([a[0], a[1], zf], [b[0], b[1], zb], [b[0], b[1], zf]);
    }
    const positions = new Float32Array(tris.length * 3);
    for (let i = 0; i < tris.length; i += 1) {
      positions[i * 3] = tris[i][0];
      positions[i * 3 + 1] = tris[i][1];
      positions[i * 3 + 2] = tris[i][2];
    }
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
    if (typeof geometry.computeVertexNormals === 'function') geometry.computeVertexNormals();
    return geometry;
  };

  const addPrism = (parent, points, thickness, material, x = 0, y = 0, z = 0, name = '') => (
    addMesh(parent, prismGeometry(points, thickness), material, x, y, z, name)
  );

  /**
   * 100% solid closed single-half tapered airfoil wedge. Base sits flush on z = 0 and the outer
   * face slopes from z = 0 to z = zSign * halfT(x), tapering rootHalfT at the hinge to tipHalfT.
   * Both halves of the flap meet at z = 0 with zero air gap; all six faces get outward normals.
   */
  const taperedFlapHalfGeometry = (quad, rootHalfT, tipHalfT, zSign) => {
    const sign = zSign < 0 ? -1 : 1;
    const xs = quad.map((point) => point[0]);
    const xMin = Math.min(...xs);
    const xMax = Math.max(...xs);
    const spanX = Math.max(1e-6, xMax - xMin);
    const halfT = (x) => {
      const t = clamp((x - xMin) / spanX, 0, 1);
      return rootHalfT + (tipHalfT - rootHalfT) * t;
    };
    const base = quad.map(([x, y]) => [x, y, 0]);
    const outer = quad.map(([x, y]) => [x, y, sign * halfT(x)]);
    const tris = [];
    const pushTri = (a, b, c) => {
      if (sign < 0) tris.push(a, c, b);
      else tris.push(a, b, c);
    };
    // Sloped outer face (windward or leeward side).
    pushTri(outer[0], outer[1], outer[2]);
    pushTri(outer[0], outer[2], outer[3]);
    // Flat z = 0 mating face (reversed winding so the half points away from the mid-plane).
    pushTri(base[0], base[2], base[1]);
    pushTri(base[0], base[3], base[2]);
    // Four solid perimeter walls closing the wedge.
    for (let i = 0; i < 4; i += 1) {
      const j = (i + 1) % 4;
      pushTri(base[i], base[j], outer[j]);
      pushTri(base[i], outer[j], outer[i]);
    }
    const positions = new Float32Array(tris.length * 3);
    for (let i = 0; i < tris.length; i += 1) {
      positions[i * 3] = tris[i][0];
      positions[i * 3 + 1] = tris[i][1];
      positions[i * 3 + 2] = tris[i][2];
    }
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
    if (typeof geometry.computeVertexNormals === 'function') geometry.computeVertexNormals();
    return geometry;
  };

  /** Chamfered rectangular coupon extruded along Y (octagonal XY footprint). */
  const chamferedSlabGeometry = (w, d, h, ch) => {
    const hw = w / 2;
    const hd = d / 2;
    const ring = [
      [-hw + ch, -hd], [hw - ch, -hd], [hw, -hd + ch], [hw, hd - ch],
      [hw - ch, hd], [-hw + ch, hd], [-hw, hd - ch], [-hw, -hd + ch],
    ];
    const yb = -h / 2;
    const yt = h / 2;
    const tris = [];
    const centerB = [0, yb, 0];
    const centerT = [0, yt, 0];
    for (let i = 0; i < ring.length; i += 1) {
      const a = ring[i];
      const b = ring[(i + 1) % ring.length];
      tris.push(centerB, [b[0], yb, b[1]], [a[0], yb, a[1]]);
      tris.push(centerT, [a[0], yt, a[1]], [b[0], yt, b[1]]);
      tris.push([a[0], yb, a[1]], [b[0], yb, b[1]], [b[0], yt, b[1]]);
      tris.push([a[0], yb, a[1]], [b[0], yt, b[1]], [a[0], yt, a[1]]);
    }
    const positions = new Float32Array(tris.length * 3);
    for (let i = 0; i < tris.length; i += 1) {
      positions[i * 3] = tris[i][0];
      positions[i * 3 + 1] = tris[i][1];
      positions[i * 3 + 2] = tris[i][2];
    }
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
    if (typeof geometry.computeVertexNormals === 'function') geometry.computeVertexNormals();
    return geometry;
  };

  /* ── stage state / orbit ──────────────────────────────────────────────── */

  const state = {
    componentId: null,
    category: null,
    kind: null,
    displayName: null,
    modelKey: null,
    hasModel: false,
    meshCount: 0,
    wireframe: false,
    showGrid: true,
    autoSpin: !reducedMotion,
    deployDemo: false,
    deployEnabled: false,
    deployProgress: 0,
    disposed: false,
  };
  const orbit = {
    theta: 0.66,
    phi: 1.16,
    radius: DEFAULT_VIEW.radius,
    targetX: DEFAULT_VIEW.targetX,
    targetY: DEFAULT_VIEW.targetY,
    targetZ: DEFAULT_VIEW.targetZ,
  };
  let orbitHome = { ...DEFAULT_VIEW, theta: 0.66, phi: 1.16 };
  let modelRoot = null;
  let deployDriver = null;
  let deployCanonical = 1;
  let demoTime = 0;
  let activeDemo = false;
  let lastPointerInteraction = -100;
  let elapsed = 0;

  const applyOrbit = () => {
    const sp = Math.sin(orbit.phi);
    camera.position.set(
      orbit.targetX + orbit.radius * sp * Math.sin(orbit.theta),
      orbit.targetY + orbit.radius * Math.cos(orbit.phi),
      orbit.targetZ + orbit.radius * sp * Math.cos(orbit.theta),
    );
    camera.lookAt(orbit.targetX, orbit.targetY, orbit.targetZ);
  };
  applyOrbit();

  const clearModel = () => {
    if (modelRoot) {
      turntable.remove(modelRoot);
      modelRoot.traverse?.((node) => {
        if (node.children) node.children = [];
      });
      modelRoot = null;
    }
    for (const geometry of modelGeometries) geometry?.dispose?.();
    for (const material of modelMaterials) material?.dispose?.();
    modelGeometries = new Set();
    modelMaterials = new Set();
    deployDriver = null;
    turntable.rotation.y = 0;
  };

  const countMeshes = (root) => {
    let count = 0;
    root.traverse?.((node) => { if (node.isMesh) count += 1; });
    return count;
  };

  /* ── shared model sub-assemblies ──────────────────────────────────────── */

  const bellProfile = (exitRadius, length, throatFactor = 0.34, steps = 18) => {
    const rThroat = Math.max(0.01, exitRadius * throatFactor);
    const pts = [];
    for (let i = 0; i <= steps; i += 1) {
      const t = i / steps;
      const r = raoRadius(rThroat, exitRadius, length, (1 - t) * length);
      pts.push([Math.max(0.005, r), t * length]);
    }
    return pts;
  };

  const addNozzleBell = (parent, x, yExit, z, exitRadius, length, outerMat, innerMat = null, name = 'engine-bell', throatFactor = 0.34) => {
    const pts = bellProfile(exitRadius, length, throatFactor);
    lathe(parent, pts, 24, outerMat, x, yExit, z, name);
    if (innerMat) {
      const inner = pts.map(([r, y]) => [Math.max(0.004, r * 0.94), y]);
      lathe(parent, inner, 18, innerMat, x, yExit + 0.002, z, `${name}-inner`);
    }
  };

  const makeBellMaterials = (kind) => {
    const raptor = kind === 'ch4-lox';
    const cold = kind === 'engine';
    if (cold) {
      return {
        outer: mat({ color: 0xd8e2ec, roughness: 0.34, metalness: 0.55, ...doubleSide }),
        inner: mat({ color: 0x334155, roughness: 0.6, metalness: 0.3, ...doubleSide }),
        band: mat({ color: 0x35d6ff, roughness: 0.4, metalness: 0.4 }),
        plumbing: mat({ color: 0xaebbc8, roughness: 0.42, metalness: 0.7 }),
        glow: basic({ color: 0x8fe8ff }),
      };
    }
    if (raptor) {
      return {
        outer: mat({ color: 0x7e8794, roughness: 0.36, metalness: 0.78, ...doubleSide }),
        inner: mat({ color: 0x120d09, roughness: 0.7, metalness: 0.25, ...doubleSide }),
        band: mat({ color: 0xc77b42, roughness: 0.32, metalness: 0.85 }),
        plumbing: mat({ color: 0xb8c3cf, roughness: 0.35, metalness: 0.8 }),
        glow: basic({ color: 0xff9b52 }),
      };
    }
    return {
      outer: mat({ color: 0x9aa6b4, roughness: 0.34, metalness: 0.78, ...doubleSide }),
      inner: mat({ color: 0x0f131a, roughness: 0.66, metalness: 0.25, ...doubleSide }),
      band: mat({ color: 0xb3764a, roughness: 0.34, metalness: 0.8 }),
      plumbing: mat({ color: 0xc3cedb, roughness: 0.33, metalness: 0.82 }),
      glow: basic({ color: 0xffa96b }),
    };
  };

  const buildOctawebCluster = (parent, cx, clusterRadius, bellRadius, bellLength, mats, opt = {}) => {
    const baseY = opt.baseY ?? 0.55;
    const puck = cyl(parent, clusterRadius, clusterRadius * 0.94, 0.28, 8, mats.frame, cx, baseY + bellLength + 0.12, 0, 'octaweb-thrust-ring');
    puck.rotation.y = Math.PI / 8;
    cyl(parent, clusterRadius * 0.82, clusterRadius * 0.82, 0.12, 24, mats.heat, cx, baseY + bellLength - 0.05, 0, 'octaweb-heatshield');
    addNozzleBell(parent, cx, baseY, 0, bellRadius, bellLength, mats.bell, mats.inner, 'octaweb-center-bell');
    const ringR = clusterRadius * 0.68;
    for (let k = 0; k < 8; k += 1) {
      const a = (Math.PI * 2 * k) / 8 + Math.PI / 8;
      const rx = cx + Math.cos(a) * ringR;
      const rz = Math.sin(a) * ringR;
      addNozzleBell(parent, rx, baseY, rz, bellRadius * 0.88, bellLength * 0.94, mats.bell, mats.inner, 'octaweb-ring-bell');
      cyl(parent, bellRadius * 0.34, bellRadius * 0.42, 0.22, 10, mats.plumbing, rx, baseY + bellLength * 0.96, rz, 'octaweb-injector');
    }
    // Gimbal actuators / structural struts on the thrust ring.
    for (let k = 0; k < 8; k += 1) {
      const a = (Math.PI * 2 * k) / 8;
      segment(
        parent,
        cx + Math.cos(a) * clusterRadius * 0.92, baseY + bellLength + 0.14, Math.sin(a) * clusterRadius * 0.92,
        cx + Math.cos(a) * clusterRadius * 0.55, baseY + bellLength + 0.62, Math.sin(a) * clusterRadius * 0.55,
        Math.max(0.025, clusterRadius * 0.045), mats.frame, 'octaweb-brace',
      );
    }
    cyl(parent, clusterRadius * 0.36, clusterRadius * 0.52, 0.28, 16, mats.frame, cx, baseY + bellLength + 0.55, 0, 'octaweb-service-ring');
  };

  // ---------------------------------------------------------------------------
  // engineLayout — Octaweb 8+1, Single Vacuum Center, Tri-Core Heavy (27 engines)

  const buildEngineLayout = (record) => {
    const group = new THREE.Group();
    group.name = 'model-engine-layout';
    const kind = record.kind;
    const mats = {
      frame: mat({ color: 0x4a5563, roughness: 0.46, metalness: 0.72 }),
      heat: mat({ color: 0x1b2029, roughness: 0.7, metalness: 0.35 }),
      bell: mat({ color: 0x8f9aa8, roughness: 0.32, metalness: 0.82, ...doubleSide }),
      darkBell: mat({ color: 0x4b5664, roughness: 0.42, metalness: 0.75, ...doubleSide }),
      inner: mat({ color: 0x11151c, roughness: 0.72, metalness: 0.25, ...doubleSide }),
      niobium: mat({ color: 0x9c7c58, roughness: 0.34, metalness: 0.8, ...doubleSide }),
      plumbing: mat({ color: 0xbcc8d5, roughness: 0.34, metalness: 0.8 }),
      orange: mat({ color: 0xff9248, roughness: 0.5, metalness: 0.3 }),
      white: mat({ color: 0xdce4ee, roughness: 0.3, metalness: 0.55 }),
    };
    let view = { radius: 5.4, targetY: 1.05, targetX: 0 };

    if (kind === 'singleCenterLayout') {
      // MVac: large niobium vacuum bell + gimbal actuator struts + powerhead silhouette.
      const exitR = 0.9;
      const length = 2.2;
      addNozzleBell(group, 0, 0.25, 0, exitR, length, mats.niobium, mats.inner, 'mvac-niobium-bell');
      for (const t of [0.18, 0.38, 0.6]) {
        const r = raoRadius(exitR * 0.34, exitR, length, (1 - t) * length);
        cyl(group, r + 0.015, r + 0.015, 0.045, 32, mats.darkBell, 0, 0.25 + t * length, 0, 'mvac-stiffening-band');
      }
      cyl(group, 0.34, 0.44, 0.48, 20, mats.frame, 0, 0.25 + length + 0.24, 0, 'mvac-combustion-chamber');
      sph(group, 0.3, mats.frame, 0, 0.25 + length + 0.56, 0, 'mvac-injector-dome');
      // Turbopump + feed plumbing silhouette.
      cyl(group, 0.18, 0.18, 0.5, 14, mats.plumbing, 0.56, 0.25 + length + 0.34, 0, 'mvac-turbopump');
      sph(group, 0.2, mats.white, 0.56, 0.25 + length + 0.64, 0, 'mvac-gas-generator');
      segment(group, 0.56, 0.25 + length + 0.15, 0, 0.12, 0.25 + length + 0.44, 0, 0.055, mats.plumbing, 'mvac-feed-duct');
      segment(group, 0.56, 0.25 + length + 0.55, 0, 0.1, 0.25 + length + 0.74, 0, 0.045, mats.white, 'mvac-gg-duct');
      // Gimbal ring + two actuator struts down to the mount ring.
      cyl(group, 0.58, 0.58, 0.14, 24, mats.frame, 0, 0.25 + length + 0.88, 0, 'mvac-gimbal-ring');
      for (const side of [-1, 1]) {
        segment(group, side * 0.52, 0.32, 0.22, side * 0.36, 0.25 + length + 0.86, 0.18, 0.065, mats.orange, 'mvac-gimbal-actuator');
      }
      cyl(group, 1.18, 1.28, 0.16, 32, mats.frame, 0, 0.1, 0, 'mvac-mount-stand');
      view = { radius: 7.2, targetY: 1.65, targetX: 0, phi: 1.16 };
      return { group, view, key: 'single-vacuum-center', deploy: null };
    }

    if (kind === 'triCoreCluster') {
      const spacing = 2.25;
      for (const cx of [-spacing, 0, spacing]) {
        buildOctawebCluster(group, cx, 1.05, 0.34, 0.9, mats, { baseY: 0.62 });
        if (cx !== 0) {
          // Side-booster attach fittings between the cores.
          box(group, 0.35, 0.22, 0.5, mats.orange, cx > 0 ? spacing / 2 : -spacing / 2, 1.45, 0.1, 'tri-core-attach-lug');
          box(group, 0.35, 0.22, 0.5, mats.orange, cx > 0 ? spacing / 2 : -spacing / 2, 2.2, -0.1, 'tri-core-attach-lug');
        }
      }
      box(group, 6.2, 0.16, 1.5, mats.frame, 0, 0.08, 0, 'tri-core-transport-cradle');
      view = { radius: 9.2, targetY: 1.35, targetX: 0, phi: 0.92 };
      return { group, view, key: 'tri-core-heavy', deploy: null };
    }

    // Default / ringWithCenter: Octaweb 8+1.
    buildOctawebCluster(group, 0, 1.52, 0.46, 0.98, mats, { baseY: 0.55 });
    for (let k = 0; k < 4; k += 1) {
      const a = (Math.PI * 2 * k) / 4 + Math.PI / 4;
      box(group, 0.28, 0.16, 0.62, mats.orange, Math.cos(a) * 1.38, 0.14, Math.sin(a) * 1.38, 'octaweb-holddown-lug', { y: -a });
    }
    cyl(group, 1.85, 1.95, 0.14, 32, mats.frame, 0, 0.07, 0, 'octaweb-transport-ring');
    view = { radius: 6.8, targetY: 1.25, targetX: 0, phi: 0.92 };
    return { group, view, key: 'octaweb-8-plus-1', deploy: null };
  };

  // ---------------------------------------------------------------------------
  // aeroSurface — Block 5 cast-titanium grid fin & Starship swept aero flap

  const buildGridFin = (record, deps) => {
    const group = new THREE.Group();
    group.name = 'model-grid-fin';
    const span = Math.max(0.4, GRID_FIN_SPEC.spanM);
    const width = Math.max(0.4, GRID_FIN_SPEC.widthM);
    const depth = Math.max(0.05, GRID_FIN_SPEC.depthM);
    const wall = Math.max(0.012, GRID_FIN_SPEC.wallM);
    const ribT = Math.max(0.012, GRID_FIN_SPEC.ribM);
    const hingeY = 2.35;

    const titanium = mat({ color: 0x5d6674, roughness: 0.48, metalness: 0.86 });
    const titaniumEdge = mat({ color: 0x8e98a6, roughness: 0.38, metalness: 0.9 });
    const titaniumDark = mat({ color: 0x3a4450, roughness: 0.46, metalness: 0.8 });
    const saddleMat = mat({ color: 0x646f7e, roughness: 0.42, metalness: 0.82 });
    const boltMat = mat({ color: 0xc6d0dc, roughness: 0.32, metalness: 0.9 });
    const hullMat = mat({ color: 0x222a34, roughness: 0.52, metalness: 0.56 });
    const hullSeamMat = mat({ color: 0x4a5563, roughness: 0.44, metalness: 0.68 });

    // Vertical Stage 1 hull test section: curved arc centered at x = -1.83 whose outer wall reaches x = 0.
    const hullRadius = 1.83;
    const hullArc = 1.15;
    const hullThetaStart = Math.PI / 2 - hullArc / 2;
    const hullHeight = 3.4;
    cyl(group, hullRadius, hullRadius, hullHeight, 40, hullMat, -hullRadius, hingeY, 0, 'grid-fin-hull-wall', {
      openEnded: true, thetaStart: hullThetaStart, thetaLength: hullArc,
    });
    cyl(group, hullRadius - 0.055, hullRadius - 0.055, hullHeight - 0.12, 36, mat({ color: 0x161c24, roughness: 0.58, metalness: 0.5, ...doubleSide }), -hullRadius, hingeY, 0, 'grid-fin-hull-liner', {
      openEnded: true, thetaStart: hullThetaStart, thetaLength: hullArc,
    });
    for (const yOff of [-1.3, -0.65, 0.65, 1.3]) {
      cyl(group, hullRadius + 0.012, hullRadius + 0.012, 0.045, 40, hullSeamMat, -hullRadius, hingeY + yOff, 0, 'grid-fin-hull-seam', {
        openEnded: true, thetaStart: hullThetaStart, thetaLength: hullArc,
      });
    }

    // Circular actuator mount plate (r = 0.22 m), pin slot and clevis at (0, hingeY, 0) facing +X.
    const mountRadius = 0.22;
    cyl(group, mountRadius, mountRadius, 0.07, 24, saddleMat, 0.015, hingeY, 0, 'grid-fin-mount-plate', { rot: { z: Math.PI / 2 } });
    box(group, 0.035, 0.09, 0.15, titaniumDark, 0.058, hingeY, 0, 'grid-fin-actuator-slot');
    box(group, 0.12, 0.16, 0.16, saddleMat, 0.06, hingeY, 0, 'grid-fin-clevis');
    for (const zOff of [-0.075, 0.075]) {
      cyl(group, 0.018, 0.018, 0.09, 8, boltMat, 0.06, hingeY + 0.17, zOff, 'grid-fin-plate-bolt');
    }

    // Y-up horizontal deploy pivot hierarchy:
    // foldPivot rotates around Z (stowed -88° = flat downward against hull; deployed 0° = flat in XZ).
    const foldPivot = new THREE.Group();
    foldPivot.name = 'grid-fin-fold-pivot';
    foldPivot.position.set(GRID_FIN_SPEC.clevisStandoffM, hingeY, 0);
    group.add(foldPivot);

    // controlPivot rotates around +X for ±20° steering deflection into the vertical airstream.
    const controlPivot = new THREE.Group();
    controlPivot.name = 'grid-fin-control-pivot';
    foldPivot.add(controlPivot);

    // frameGroup sits at the radial mid-span so its local X runs -span/2 .. +span/2 (root 0 .. tip span).
    const frameGroup = new THREE.Group();
    frameGroup.name = 'grid-fin-frame';
    frameGroup.position.set(span / 2, 0, 0);
    controlPivot.add(frameGroup);

    // Titanium hinge shaft along Z mating into the clevis.
    cyl(controlPivot, 0.055, 0.055, 0.26, 12, boltMat, 0, 0, 0, 'grid-fin-hinge', { rot: { x: Math.PI / 2 } });
    box(controlPivot, 0.16, 0.14, 0.22, saddleMat, 0, 0, 0, 'grid-fin-root-drive-block');

    const x0 = -span / 2;
    const x1 = span / 2;
    const shoulderSpan = span * 0.26;
    const xShoulder = x0 + shoulderSpan;
    const mainSpan = span - shoulderSpan;
    const earHalfW = width * 0.27;
    const fullHalfW = width * 0.50;
    const saddleDepth = span * 0.14;

    // Exported silhouette functions from vehicle-mesh.js in the horizontal XZ fin plane.
    const outerHalfW = (x) => {
      if (x >= xShoulder) return fullHalfW;
      const t = clamp((x - x0) / Math.max(1e-6, shoulderSpan), 0, 1);
      return earHalfW + (fullHalfW - earHalfW) * Math.sin(t * (Math.PI * 0.5));
    };
    const xTopAt = (z) => {
      const az = Math.abs(z);
      if (az >= earHalfW) return x0;
      return x0 + saddleDepth * Math.cos((az / earHalfW) * (Math.PI * 0.5));
    };
    const depthAt = (x) => {
      const tSpan = clamp((x - x0) / span, 0, 1);
      return depth * (0.42 + 0.58 * Math.sin(Math.min(1, tSpan * 1.25) * (Math.PI * 0.5)));
    };

    // 1. Tip rail (+X edge), lying flat in XZ with cell depth along Y.
    box(frameGroup, wall * 1.15, depth * 0.94, width, titanium, x1, 0, 0, 'grid-fin-frame-bar');

    // 2. Parallel ±Z side rails + 6-segment curved shoulders sweeping out from the hinge ears.
    const shoulderSegs = 6;
    for (const side of [-1, 1]) {
      box(
        frameGroup, mainSpan, depth, wall, titanium,
        xShoulder + mainSpan / 2, 0, side * fullHalfW, 'grid-fin-frame-bar',
      );
      for (let s = 0; s < shoulderSegs; s += 1) {
        const ax = x0 + (shoulderSpan * s) / shoulderSegs;
        const bx = x0 + (shoulderSpan * (s + 1)) / shoulderSegs;
        const az = outerHalfW(ax) * side;
        const bz = outerHalfW(bx) * side;
        const dx = bx - ax;
        const dz = bz - az;
        const sLen = Math.hypot(dx, dz);
        const segD = depthAt((ax + bx) * 0.5);
        const bar = box(
          frameGroup, sLen * 1.04, segD, wall * 1.08, titanium,
          (ax + bx) * 0.5, 0, (az + bz) * 0.5, 'grid-fin-frame-bar',
        );
        bar.rotation.y = -Math.atan2(dz, dx);
      }
      // Hinge ear lug at the root corner (x0, ±earHalfW).
      box(frameGroup, 0.08, depthAt(x0), 0.06, titanium, x0 + 0.02, 0, side * earHalfW, 'grid-fin-frame-bar');
    }

    // 3. Concave 6-segment top actuator saddle arch cradling the circular mount plate.
    const saddleSegs = 6;
    for (let s = 0; s < saddleSegs; s += 1) {
      const za = -earHalfW + (2 * earHalfW * s) / saddleSegs;
      const zb = -earHalfW + (2 * earHalfW * (s + 1)) / saddleSegs;
      const xa = xTopAt(za);
      const xb = xTopAt(zb);
      const dx = xb - xa;
      const dz = zb - za;
      const sLen = Math.hypot(dx, dz);
      const segD = depthAt((xa + xb) * 0.5);
      const bar = box(
        frameGroup, sLen * 1.05, segD, wall * 1.25, titaniumEdge,
        (xa + xb) * 0.5, 0, (za + zb) * 0.5, 'grid-fin-frame-bar',
      );
      bar.rotation.y = -Math.atan2(dz, dx);
    }

    // Analytically clip ±45° lines in the XZ plane against the curved shoulders and concave saddle.
    const clipDiagonal = (slope, c) => {
      const samples = SIM_HZ;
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
        const z = slope * x + c;
        const inside = Math.abs(z) <= Math.max(0, outerHalfW(x) - wall * 0.45) && x >= xTopAt(z) + wall * 0.35;
        if (inside) {
          if (curStart === null) curStart = x;
          curEnd = x;
        } else {
          flush();
        }
      }
      flush();
      if (bestStart === null || bestEnd === null) return null;
      const zA = slope * bestStart + c;
      const zB = slope * bestEnd + c;
      const segLen = Math.hypot(bestEnd - bestStart, zB - zA);
      if (segLen < 0.08) return null;
      return { cx: (bestStart + bestEnd) * 0.5, cz: (zA + zB) * 0.5, len: segLen };
    };

    // Authentic dense 6x8 open ±45° cast-titanium diamond honeycomb (13 intercepts per direction).
    const countPerDir = 13;
    const cRange = (span + width) * 0.44;
    for (const slope of [1, -1]) {
      const angle = slope > 0 ? Math.PI / 4 : -Math.PI / 4;
      for (let i = 0; i < countPerDir; i += 1) {
        const frac = countPerDir === 1 ? 0.5 : i / (countPerDir - 1);
        const c = -cRange + 2 * cRange * frac;
        const seg = clipDiagonal(slope, c);
        if (!seg) continue;
        const ribDepth = depthAt(seg.cx) * 0.94;
        const rib = box(
          frameGroup, seg.len, ribDepth, ribT, titanium,
          seg.cx, 0, seg.cz, 'grid-fin-rib',
        );
        rib.rotation.y = -angle;
      }
    }

    // Scalloped leading-edge sawtooth teeth along both outer ±Z rails.
    for (const side of [-1, 1]) {
      for (let i = 0; i < 7; i += 1) {
        const x = xShoulder + (x1 - xShoulder - 0.08) * ((i + 0.5) / 7);
        box(
          frameGroup, 0.075, 0.075, wall * 1.15, titaniumEdge,
          x, -depth / 2 - 0.022, side * fullHalfW, 'grid-fin-tooth',
          { y: Math.PI / 4 },
        );
      }
    }

    const deployDuration = COMPONENT_DEPLOY_SECONDS.gridFin;
    const stowedFold = -(Math.PI / 2 - 0.03);
    const apply = (progress, time = 0, active = false) => {
      const p = clamp(progress, 0, 1);
      foldPivot.rotation.z = stowedFold * (1 - p);
      let steer = 0;
      if (active) {
        const nearDeployed = clamp((p - 0.78) / 0.22, 0, 1);
        steer = Math.sin((time / deployDuration) * Math.PI * 2) * deg(20) * nearDeployed;
      }
      controlPivot.rotation.x = steer;
    };
    apply(1, 0, false);
    const view = { radius: Math.max(4.6, span * 3.1), targetY: hingeY, targetX: span * 0.5, phi: 0.95 };
    return {
      group, view, key: 'grid-fin-titanium-b5',
      deploy: { canonical: 1, duration: deployDuration, apply, capacity: true },
    };
  };

  const buildStarshipFlap = (record) => {
    const group = new THREE.Group();
    group.name = 'model-starship-flap';
    const tileMat = mat({ color: 0x111419, roughness: 0.9, metalness: 0.06, ...doubleSide });
    const steelMat = mat({ color: 0xd0d9e4, roughness: 0.32, metalness: 0.72, ...doubleSide });
    const steelDark = mat({ color: 0x7f8b99, roughness: 0.38, metalness: 0.74 });
    const hingeMat = mat({ color: 0x5f6b79, roughness: 0.42, metalness: 0.78 });
    const fairingMat = mat({ color: 0xc2ccd8, roughness: 0.3, metalness: 0.8 });
    const orangeMat = mat({ color: 0xff7a2f, roughness: 0.5, metalness: 0.3 });

    // Static curved hull fixture section behind the hinge.
    cyl(group, 1.15, 1.15, 2.9, 32, mat({ color: 0x1b222d, roughness: 0.56, metalness: 0.5 }), -0.5, 1.9, 0, 'flap-hull-fixture', {
      openEnded: true, thetaStart: -Math.PI * 0.45, thetaLength: Math.PI * 0.9,
    });
    for (let k = 0; k < 4; k += 1) {
      const y = 0.9 + k * 0.66;
      cyl(group, 1.17, 1.17, 0.035, 28, steelDark, -0.5, y, 0, 'flap-fixture-seam', {
        openEnded: true, thetaStart: -Math.PI * 0.45, thetaLength: Math.PI * 0.9,
      });
    }
    // Sculpted actuator cove + sleek rounded stainless hinge fairing along the hull fixture.
    box(group, 0.28, 2.7, 0.46, hingeMat, -0.18, 1.85, 0, 'flap-hinge-cove');
    cyl(group, 0.17, 0.17, 2.86, 18, fairingMat, -0.035, 1.85, 0, 'flap-hinge-fairing');
    cyl(group, 0.22, 0.22, 0.5, 16, hingeMat, -0.02, 0.62, 0, 'flap-hinge-actuator');
    cyl(group, 0.22, 0.22, 0.5, 16, hingeMat, -0.02, 3.08, 0, 'flap-hinge-actuator');
    box(group, 0.4, 0.16, 0.58, orangeMat, -0.02, 1.85, 0, 'flap-hinge-fairing-band');

    const hinge = new THREE.Group();
    hinge.name = 'starship-flap-hinge';
    hinge.position.set(0.12, 1.85, 0);
    group.add(hinge);

    // Authentic swept aft-flap planform: rootChord 3.2 m, span 1.9 m, tipChord 1.35 m.
    const quad = [
      [0.0, -1.60],   // root bottom (near aft skirt)
      [1.9, -1.25],   // tip bottom
      [1.9, 0.15],    // tip top
      [0.0, 1.60],    // root top (steep swept leading edge)
    ];
    const rootHalfT = 0.22;
    const tipHalfT = 0.045;
    // Two closed solid wedge halves meet flush at z = 0: matte black TPS windward, 304L leeward.
    addMesh(
      hinge, taperedFlapHalfGeometry(quad, rootHalfT, tipHalfT, 1), tileMat,
      0, 0, 0, 'starship-flap-tps-half',
    );
    addMesh(
      hinge, taperedFlapHalfGeometry(quad, rootHalfT, tipHalfT, -1), steelMat,
      0, 0, 0, 'starship-flap-steel-half',
    );
    // Root hinge shaft, rounded stainless root collar and actuator horn.
    cyl(hinge, 0.11, 0.11, 3.14, 16, hingeMat, 0.03, 0, 0, 'starship-flap-hinge-shaft');
    cyl(hinge, 0.16, 0.16, 2.88, 18, fairingMat, 0.0, 0, 0, 'starship-flap-hinge-collar');
    box(hinge, 0.16, 0.52, 0.42, orangeMat, 0.08, -1.09, 0, 'starship-flap-actuator-horn');

    // Deploy demo oscillation: 0° ↔ 55° around the vertical Y hinge axis.
    const maxDeflect = deg(55);
    const apply = (progress, time, active) => {
      const angle = active
        ? (0.5 - 0.5 * Math.cos((time / COMPONENT_DEPLOY_SECONDS.aeroFlap) * Math.PI * 2)) * maxDeflect
        : 0;
      hinge.rotation.y = angle;
    };
    apply(0, 0, false);
    const view = { radius: 6.2, targetY: 1.85, targetX: 1.0 };
    return {
      group, view, key: 'starship-aero-flaps',
      deploy: { canonical: 0, duration: COMPONENT_DEPLOY_SECONDS.aeroFlap, apply, capacity: true, oscillating: true },
    };
  };

  const buildAeroSurface = (record) => {
    const deployable = Boolean(record.capabilities?.stowable || record.kind === 'diamondLatticeFin');
    return deployable ? buildGridFin(record) : buildStarshipFlap(record);
  };

  // ---------------------------------------------------------------------------
  // recoveryMechanism — Block 5 swing-out leg & Mechazilla catch fitting pins

  const buildLandingLeg = () => {
    const group = new THREE.Group();
    group.name = 'model-landing-leg';
    // Exact 1:1 Falcon 9 Block 5 4-leg landing gear ported from vehicle-mesh.js (Z-up → Y-up).
    const hullR = 1.83;
    const hingeY = 5.45;
    const octawebBottom = 5.05;
    const octawebTop = 7.35;
    const tankTop = 16.5;
    const carbon = mat({ color: 0x15191f, roughness: 0.5, metalness: 0.22 });
    const carbonMatte = mat({ color: 0x0d1116, roughness: 0.68, metalness: 0.14 });
    const carbonEdge = mat({ color: 0x242b35, roughness: 0.48, metalness: 0.26 });
    const steel = mat({ color: 0x8e96a0, roughness: 0.36, metalness: 0.68 });
    const steelDark = mat({ color: 0x394351, roughness: 0.48, metalness: 0.72 });
    const darkMetal = mat({ color: 0x2a3038, roughness: 0.5, metalness: 0.65 });
    const metal = mat({ color: 0xbec6d0, roughness: 0.36, metalness: 0.68 });
    const white = mat({ color: 0xd8e0ea, roughness: 0.36, metalness: 0.42 });
    const weldMat = mat({ color: 0xb4bec9, roughness: 0.4, metalness: 0.5 });
    const chrome = mat({ color: 0xcfd9e5, roughness: 0.2, metalness: 0.92 });
    const cavityMat = mat({ color: 0x080b0f, roughness: 0.9, metalness: 0.15 });

    // White Stage 1 lower RP-1 tank barrel (y = 7.35 .. 16.5 m) with weld rings + ±X raceways.
    const tankH = tankTop - octawebTop;
    const tankCenter = (octawebTop + tankTop) / 2;
    cyl(group, hullR, hullR, tankH, 40, white, 0, tankCenter, 0, 'leg-stage1-tank');
    for (let y = octawebTop + 0.9; y < tankTop - 0.25; y += 1.5) {
      cyl(group, hullR + 0.012, hullR + 0.012, 0.045, 40, weldMat, 0, y, 0, 'leg-hull-weld-ring');
    }
    for (const sx of [-1, 1]) {
      box(group, 0.18, tankH - 0.3, 0.30, steelDark, sx * (hullR + 0.02), tankCenter, 0, 'leg-stage1-raceway');
    }

    // Jet-black Octaweb thermal skirt (y = 5.05 .. 7.35 m), lower bulkhead and 9 Merlin 1D exit hints.
    const octaH = octawebTop - octawebBottom;
    const octaCenter = (octawebBottom + octawebTop) / 2;
    cyl(group, hullR, hullR, octaH, 40, carbonMatte, 0, octaCenter, 0, 'leg-octaweb-skirt');
    cyl(group, hullR + 0.015, hullR + 0.015, 0.09, 40, carbonEdge, 0, octawebBottom + 0.12, 0, 'leg-octaweb-lower-rim');
    cyl(group, hullR + 0.015, hullR + 0.015, 0.08, 40, carbonEdge, 0, octawebTop - 0.06, 0, 'leg-octaweb-upper-rim');
    cyl(group, hullR - 0.08, hullR - 0.08, 0.12, 40, steelDark, 0, octawebBottom - 0.02, 0, 'leg-octaweb-bulkhead');
    const addMerlinHint = (x, z) => {
      addNozzleBell(group, x, octawebBottom - 0.76, z, 0.36, 0.75, darkMetal, null, 'merlin-1d-exit-nozzle-hint');
      cyl(group, 0.29, 0.29, 0.05, 14, cavityMat, x, octawebBottom - 0.735, z, 'merlin-1d-nozzle-interior');
    };
    addMerlinHint(0, 0);
    for (let k = 0; k < 8; k += 1) {
      const a = (Math.PI * 2 * k) / 8 + Math.PI / 8;
      addMerlinHint(Math.cos(a) * 1.12, Math.sin(a) * 1.12);
    }

    const cowlingLen = Math.max(4.5, LANDING_LEG_SPEC.minCowlingLengthM);
    const anchorX = hullR + 0.05;
    const anchorLocalY = cowlingLen * LANDING_LEG_SPEC.pistonHullFraction;
    const attachLocalY = cowlingLen * LANDING_LEG_SPEC.pistonLegTipFraction;
    const stowedAngle = -0.006;
    const deployedAngle = -(Math.PI - LANDING_LEG_SPEC.visualDeployedTilt);
    const legs = [];

    for (let k = 0; k < 4; k += 1) {
      const az = (Math.PI * 2 * k) / 4;
      const azimuth = new THREE.Group();
      azimuth.name = `leg-azimuth-${k + 1}`;
      azimuth.position.set(0, hingeY, 0);
      azimuth.rotation.y = -az;
      group.add(azimuth);

      // Compact dark steel hull clevis bracket for the telescoping piston anchor.
      box(azimuth, 0.30, 0.52, 0.56, steelDark, anchorX, anchorLocalY, 0, 'leg-piston-hull-clevis');

      const hinge = new THREE.Group();
      hinge.name = `leg-hinge-${k + 1}`;
      hinge.position.set(hullR, 0, 0);
      azimuth.add(hinge);

      // Shared Block 5 leg shell from leg-model.js is authored Z-up (+z hinge to foot, -x
      // outboard). These two frames map it into the component stage's Y-up hinge frame:
      // local (x, y, z) -> hinge (-x, z, y), so -x outboard becomes +X outboard here.
      const shellYaw = new THREE.Group();
      shellYaw.name = `leg-frame-yaw-${k + 1}`;
      shellYaw.rotation.y = Math.PI;
      hinge.add(shellYaw);
      const shellFrame = new THREE.Group();
      shellFrame.name = `leg-frame-${k + 1}`;
      shellFrame.rotation.x = -Math.PI / 2;
      shellYaw.add(shellFrame);
      const shellGeometries = [];
      const shellBuild = buildLegShell({
        THREE,
        pivot: shellFrame,
        length: cowlingLen,
        hullRadius: hullR,
        materials: { carbon, darkMetal, metal },
        geometries: shellGeometries,
      });
      for (const geometry of shellGeometries) trackGeo(geometry);
      const footpad = shellBuild.footpad;

      const reach = hullR - Math.sqrt(hullR ** 2 - 1.02 ** 2) + 0.1;
      for (const side of [-1, 1]) {
        box(azimuth, reach, 0.24, 0.22, steelDark, hullR + 0.02 - reach / 2, 0, side * 1.02, 'leg-hinge-bracket');
      }

      // Leg spine piston attachment bracket.
      box(hinge, 0.34, 0.30, 0.46, steelDark, 0.0, attachLocalY, 0, 'leg-piston-leg-bracket');

      // Three-stage telescoping strut: outer carbon housing, dark mid sleeve and inner piston.
      const makeRod = (radius, material, name) => {
        const rod = addMesh(
          azimuth, new THREE.CylinderGeometry(radius, radius, 1.0, 10), material, 0, 0, 0, name,
        );
        rod.visible = false;
        return rod;
      };
      const outerStrut = makeRod(0.23, carbon, 'leg-strut');
      const mid = makeRod(0.17, darkMetal, 'leg-piston-mid');
      const piston = makeRod(0.11, chrome, 'leg-piston');
      legs.push({ hinge, footpad, outerStrut, mid, piston });
    }

    const apply = (progress) => {
      const p = clamp(progress, 0, 1);
      const angle = stowedAngle + (deployedAngle - stowedAngle) * p;
      const attachX = hullR - attachLocalY * Math.sin(angle);
      const attachY = attachLocalY * Math.cos(angle);
      const dx = attachX - anchorX;
      const dy = attachY - anchorLocalY;
      const dist = Math.hypot(dx, dy);
      const ux = dx / Math.max(1e-6, dist);
      const uy = dy / Math.max(1e-6, dist);
      const outerLen = Math.max(0.1, dist * 0.4);
      const innerLen = Math.max(0.1, dist * 0.4);
      const visible = p > 0.02;
      const rodAngle = -Math.atan2(dx, dy);
      const footScale = 0.2 + 0.8 * p;
      for (const leg of legs) {
        leg.hinge.rotation.z = angle;
        leg.footpad.position.z = cowlingLen * (0.99 + 0.04 * p);
        leg.footpad.rotation.y = -angle;
        leg.footpad.scale?.set?.(footScale, footScale, footScale);
        leg.outerStrut.visible = visible;
        leg.mid.visible = visible;
        leg.piston.visible = visible;
        if (!visible) continue;
        leg.outerStrut.position.set(anchorX + ux * outerLen * 0.5, anchorLocalY + uy * outerLen * 0.5, 0);
        leg.outerStrut.rotation.z = rodAngle;
        if (leg.outerStrut.scale?.set) leg.outerStrut.scale.set(1, outerLen, 1);
        leg.mid.position.set((anchorX + attachX) / 2, (anchorLocalY + attachY) / 2, 0);
        leg.mid.rotation.z = rodAngle;
        if (leg.mid.scale?.set) leg.mid.scale.set(1, outerLen, 1);
        leg.piston.position.set(attachX - ux * innerLen * 0.5, attachY - uy * innerLen * 0.5, 0);
        leg.piston.rotation.z = rodAngle;
        if (leg.piston.scale?.set) leg.piston.scale.set(1, innerLen, 1);
      }
    };
    apply(1);
    const view = { radius: 22.0, targetY: 5.8, targetX: 0, theta: 0.72, phi: 1.18 };
    return {
      group, view, key: 'swing-out-legs-b5',
      deploy: { canonical: 1, duration: COMPONENT_DEPLOY_SECONDS.landingLeg, apply, capacity: true },
    };
  };

  const buildCatchFittings = () => {
    const group = new THREE.Group();
    group.name = 'model-catch-fittings';
    const steel = mat({ color: 0xc8d2de, roughness: 0.34, metalness: 0.62 });
    const steelDark = mat({ color: 0x3b444f, roughness: 0.48, metalness: 0.72 });
    const finSteel = mat({ color: 0x4c5664, roughness: 0.44, metalness: 0.78 });
    const finEdge = mat({ color: 0x8e9aa8, roughness: 0.36, metalness: 0.82 });
    const steelLight = mat({ color: 0xd0dae6, roughness: 0.26, metalness: 0.86 });
    const steelWeld = mat({ color: 0xbac4d0, roughness: 0.38, metalness: 0.58 });
    const innerLiner = mat({ color: 0x1c222a, roughness: 0.64, metalness: 0.52, ...doubleSide });
    const boosterR = 2.6;
    const arc = deg(96);
    const hullH = 4.6;
    const hullCenterY = hullH / 2;
    const hullThetaStart = Math.PI / 2 - arc / 2;

    // Curved brushed 304L stainless Super Heavy upper hull arc (ultra-subtle weld seams).
    cyl(group, boosterR, boosterR, hullH, 48, steel, 0, hullCenterY, 0, 'catch-booster-ring-section', {
      openEnded: true, thetaStart: hullThetaStart, thetaLength: arc,
    });
    for (const y of [1.55, 3.15]) {
      cyl(group, boosterR + 0.005, boosterR + 0.005, 0.02, 48, steelWeld, 0, y, 0, 'catch-hull-weld-seam', {
        openEnded: true, thetaStart: hullThetaStart, thetaLength: arc,
      });
    }
    for (const y of [0.05, hullH - 0.05]) {
      cyl(group, boosterR + 0.025, boosterR + 0.025, 0.07, 48, steelDark, 0, y, 0, 'catch-hull-flange', {
        openEnded: true, thetaStart: hullThetaStart, thetaLength: arc,
      });
    }
    cyl(group, boosterR - 0.06, boosterR - 0.06, hullH - 0.08, 42, innerLiner, 0, hullCenterY, 0, 'catch-ring-inner-liner', {
      openEnded: true, thetaStart: hullThetaStart, thetaLength: arc,
    });

    // HORIZONTAL XZ V3 octagonal waffle grid fin flush on the tank-wall actuator pod.
    const finY = 2.85;
    cyl(
      group, 0.36, 0.38, 0.52, 24, steelDark, boosterR + 0.06, finY, 0,
      'catch-fin-actuator-pod', { rot: { z: Math.PI / 2 } },
    );
    cyl(
      group, 0.21, 0.21, 0.58, 20, steelLight, boosterR + 0.32, finY, 0,
      'catch-fin-steering-shaft', { rot: { z: Math.PI / 2 } },
    );
    box(group, 0.36, 0.34, 0.66, steelDark, boosterR + 0.48, finY, 0, 'catch-fin-root-knuckle');

    const finRoot = new THREE.Group();
    finRoot.name = 'catch-horizontal-grid-fin-root';
    finRoot.position.set(boosterR + 0.48, finY, 0);
    group.add(finRoot);
    const span = 2.55;
    const width = 1.95;
    const depth = 0.24;
    const wallT = 0.085;
    const ribT = 0.048;
    const hw = width / 2;
    const cRoot = 0.34;
    const cTip = 0.54;
    const poly = [
      [0, -hw + cRoot], [cRoot, -hw], [span - cTip, -hw], [span, -hw + cTip],
      [span, hw - cTip], [span - cTip, hw], [cRoot, hw], [0, hw - cRoot],
    ];
    for (let i = 0; i < poly.length; i += 1) {
      const [ax, az] = poly[i];
      const [bx, bz] = poly[(i + 1) % poly.length];
      const dx = bx - ax;
      const dz = bz - az;
      const len = Math.hypot(dx, dz);
      const bar = box(finRoot, len * 1.02, depth, wallT, finSteel, (ax + bx) / 2, 0, (az + bz) / 2, 'catch-fin-frame');
      bar.rotation.y = -Math.atan2(dz, dx);
      // Crisp top/bottom machined rim highlight along the outer perimeter walls.
      const rim = box(finRoot, len * 1.02, 0.025, wallT + 0.012, finEdge, (ax + bx) / 2, depth * 0.49, (az + bz) / 2, 'catch-fin-rim');
      rim.rotation.y = -Math.atan2(dz, dx);
    }
    const addDiagFamily = (dirX, dirZ, cStep) => {
      const dLen = Math.hypot(dirX, dirZ) || 1;
      const nx = dirX / dLen;
      const nz = dirZ / dLen;
      const tx = -nz;
      const tz = nx;
      let minC = Infinity;
      let maxC = -Infinity;
      for (const [px, pz] of poly) {
        const c = px * nx + pz * nz;
        if (c < minC) minC = c;
        if (c > maxC) maxC = c;
      }
      const firstC = Math.ceil((minC + 0.04) / cStep) * cStep;
      for (let c = firstC; c <= maxC - 0.04; c += cStep) {
        const p0x = c * nx;
        const p0z = c * nz;
        const ts = [];
        for (let i = 0; i < poly.length; i += 1) {
          const [ax, az] = poly[i];
          const [bx, bz] = poly[(i + 1) % poly.length];
          const ex = bx - ax;
          const ez = bz - az;
          const denom = tx * ez - tz * ex;
          if (Math.abs(denom) < 1e-9) continue;
          const qx = ax - p0x;
          const qz = az - p0z;
          const t = (qx * ez - qz * ex) / denom;
          const u = (qx * tz - qz * tx) / denom;
          if (u >= -1e-6 && u <= 1 + 1e-6) ts.push(t);
        }
        if (ts.length < 2) continue;
        ts.sort((a, b) => a - b);
        const tMin = ts[0] + 0.04;
        const tMax = ts[ts.length - 1] - 0.04;
        if (tMax - tMin < 0.10) continue;
        const mid = (tMin + tMax) / 2;
        const len = tMax - tMin;
        const rib = box(
          finRoot, len, depth * 0.88, ribT, finEdge,
          p0x + tx * mid, 0, p0z + tz * mid, 'catch-fin-rib',
        );
        rib.rotation.y = -Math.atan2(tz, tx);
      }
    };
    addDiagFamily(1, 1, 0.31);
    addDiagFamily(1, -1, 0.31);

    // Single heavy forged catch hardpoint / lifting trunnion directly beneath the grid-fin root.
    const pinY = finY - 0.96;
    box(group, 0.34, 1.08, 0.88, steelDark, boosterR + 0.08, pinY + 0.08, 0, 'catch-load-spreader');
    for (const sideY of [-1, 1]) {
      const gusset = box(group, 0.56, 0.14, 0.38, steelDark, boosterR + 0.14, pinY + sideY * 0.36, 0, 'catch-load-gusset-rib');
      gusset.rotation.z = sideY * 0.48;
    }
    const pinStart = boosterR + 0.04;
    const pinLength = 1.06;
    cyl(
      group, 0.21, 0.23, pinLength, 24, steelLight, pinStart + pinLength / 2, pinY, 0,
      'catch-load-pin', { rot: { z: Math.PI / 2 } },
    );
    cyl(
      group, 0.29, 0.31, 0.14, 24, steelDark, boosterR + 0.28, pinY, 0,
      'catch-pin-collar', { rot: { z: Math.PI / 2 } },
    );
    cyl(
      group, 0.16, 0.21, 0.14, 20, steelDark, pinStart + pinLength + 0.07, pinY, 0,
      'catch-pin-tip-bevel', { rot: { z: Math.PI / 2 } },
    );
    // Flat underside bearing saddle resting on the chopstick catch track.
    box(group, 0.72, 0.11, 0.46, steelDark, boosterR + 0.62, pinY - 0.22, 0, 'catch-pin-bearing-pad');
    // Subtle flange bolts on the load spreader (zero floating side prongs).
    for (const zOff of [-0.30, 0.30]) {
      for (const yOff of [-0.28, 0.40]) {
        cyl(
          group, 0.036, 0.036, 0.08, 8, steelLight, boosterR + 0.26, pinY + yOff, zOff,
          'catch-spreader-bolt', { rot: { z: Math.PI / 2 } },
        );
      }
    }

    const view = { radius: 8.2, targetY: 2.35, targetX: boosterR + 1.05, theta: 0.78, phi: 0.92 };
    return { group, view, key: 'catch-fitting-pins', deploy: null };
  };

  const buildShipCatchFitting = () => {
    const group = new THREE.Group();
    group.name = 'model-ship-catch-fittings';
    const steelMat = mat({ color: 0xd0d9e4, roughness: 0.30, metalness: 0.78, ...doubleSide });
    const steelDark = mat({ color: 0x394351, roughness: 0.46, metalness: 0.72 });
    const steelLight = mat({ color: 0xb4c0cd, roughness: 0.28, metalness: 0.88 });
    const weldMat = mat({ color: 0x9aa6b4, roughness: 0.36, metalness: 0.8 });
    const tileMat = mat({ color: 0x111419, roughness: 0.9, metalness: 0.06, ...doubleSide });
    const tileSeamMat = mat({ color: 0x05070a, roughness: 0.95, metalness: 0.04 });
    const innerLiner = mat({ color: 0x222a34, roughness: 0.6, metalness: 0.6, ...doubleSide });
    const shipR = 2.3;
    const arc = deg(112);
    const hullH = 4.0;
    const hullCenterY = hullH / 2;
    const arcStart = Math.PI / 2 - arc / 2;

    // Leeward half (z < 0): bright brushed 304L stainless steel with weld seams.
    cyl(group, shipR, shipR, hullH, 44, steelMat, 0, hullCenterY, 0, 'ship-catch-hull-stainless', {
      openEnded: true, thetaStart: Math.PI / 2, thetaLength: arc / 2,
    });
    // Windward half (z >= 0): matte black ceramic TPS shell offset +0.03 m.
    cyl(group, shipR + 0.03, shipR + 0.03, hullH, 40, tileMat, 0, hullCenterY, 0, 'ship-catch-hull-tps', {
      openEnded: true, thetaStart: arcStart, thetaLength: arc / 2,
    });
    // Angled leeward TPS flare wrapping around the catch outgrowth zone.
    cyl(group, shipR + 0.036, shipR + 0.036, 2.2, 16, tileMat, 0, 1.8, 0, 'ship-catch-tps-leeward-flare', {
      openEnded: true, thetaStart: Math.PI / 2, thetaLength: 0.42,
    });
    for (const y of [0.12, 1.4, 2.7, 3.88]) {
      cyl(group, shipR + 0.012, shipR + 0.012, 0.04, 40, weldMat, 0, y, 0, 'ship-catch-stainless-weld-seam', {
        openEnded: true, thetaStart: Math.PI / 2, thetaLength: arc / 2,
      });
    }
    for (const y of [0.42, 1.05, 2.5, 3.3]) {
      cyl(group, shipR + 0.048, shipR + 0.048, 0.025, 40, tileSeamMat, 0, y, 0, 'ship-catch-tps-seam-line', {
        openEnded: true, thetaStart: arcStart, thetaLength: arc / 2,
      });
    }
    for (const y of [1.1, 2.5]) {
      cyl(group, shipR + 0.054, shipR + 0.054, 0.025, 16, tileSeamMat, 0, y, 0, 'ship-catch-tps-flare-seam', {
        openEnded: true, thetaStart: Math.PI / 2, thetaLength: 0.42,
      });
    }
    cyl(group, shipR - 0.06, shipR - 0.06, hullH - 0.08, 40, innerLiner, 0, hullCenterY, 0, 'ship-catch-inner-liner', {
      openEnded: true, thetaStart: arcStart, thetaLength: arc,
    });

    // Starship sculpted catch outgrowth at y = 1.75 m mounted at x = shipR inside TPS flare.
    const outY = 1.75;
    const outH = 1.55;
    const outW = 0.62;
    const yBottom = outY - outH / 2;
    const yTop = outY + outH / 2;
    const xHull = shipR - 0.04;
    const xOut = shipR + 0.62;
    const xUp = shipR + 0.16;
    const halfW = outW / 2;
    const H0 = [xHull, yBottom, -halfW];
    const H1 = [xHull, yBottom, halfW];
    const H2 = [xHull, yTop, halfW];
    const H3 = [xHull, yTop, -halfW];
    const O0 = [xOut, yBottom, -halfW * 0.9];
    const O1 = [xOut, yBottom, halfW * 0.9];
    const O2 = [xUp, yTop, halfW * 0.45];
    const O3 = [xUp, yTop, -halfW * 0.45];
    const shroudTris = [
      // Flush hull base (outward -X).
      H0, H1, H2, H0, H2, H3,
      // Flat bottom (outward -Y).
      H0, O0, O1, H0, O1, H1,
      // Flat top (outward +Y).
      H3, H2, O2, H3, O2, O3,
      // Sloped hypersonic leading ramp (outward +X/+Y).
      O0, O3, O2, O0, O2, O1,
      // Leeward side cheek (outward -Z).
      H0, H3, O3, H0, O3, O0,
      // Windward side cheek (outward +Z).
      H1, O1, O2, H1, O2, H2,
    ];
    const shroudPos = new Float32Array(shroudTris.length * 3);
    for (let i = 0; i < shroudTris.length; i += 1) {
      shroudPos[i * 3] = shroudTris[i][0];
      shroudPos[i * 3 + 1] = shroudTris[i][1];
      shroudPos[i * 3 + 2] = shroudTris[i][2];
    }
    const shroudGeo = new THREE.BufferGeometry();
    shroudGeo.setAttribute('position', new THREE.Float32BufferAttribute(shroudPos, 3));
    if (typeof shroudGeo.computeVertexNormals === 'function') shroudGeo.computeVertexNormals();
    addMesh(group, shroudGeo, tileMat, 0, 0, 0, 'ship-catch-outgrowth-shroud');

    // Underside recessed forged-steel catch lug & load socket tucked into flat bottom cutout.
    box(group, 0.52, 0.14, 0.50, steelDark, shipR + 0.20, yBottom - 0.05, 0, 'ship-catch-gusset-plate');
    box(group, 0.34, 0.24, 0.24, steelDark, shipR + 0.28, yBottom - 0.13, 0, 'ship-catch-load-socket');
    for (const zOff of [-0.27, 0.27]) {
      box(group, 0.30, 0.22, 0.10, steelDark, shipR + 0.28, yBottom - 0.11, zOff, 'ship-catch-load-socket-lug');
    }
    cyl(
      group, 0.14, 0.14, 0.72, 16, steelLight, shipR + 0.28, yBottom - 0.16, 0,
      'ship-catch-lug-pin', { rot: { x: Math.PI / 2 } },
    );

    // Forward flap aft-root reference cue right above the catch outgrowth (y = 3.25 .. 3.95 m).
    box(group, 0.46, 0.70, 1.08, steelDark, shipR + 0.10, 3.60, 0, 'ship-forward-flap-hinge-aerocover');
    box(group, 0.24, 0.62, 0.92, tileMat, shipR + 0.30, 3.60, 0, 'ship-forward-flap-aerocover-tps');
    cyl(
      group, 0.16, 0.16, 0.98, 14, tileMat, shipR + 0.24, 3.60, 0,
      'ship-forward-flap-hinge-barrel', { rot: { x: Math.PI / 2 } },
    );

    const view = { radius: 6.4, targetY: 1.9, targetX: shipR * 0.58, theta: 0.95, phi: 1.10 };
    return { group, view, key: 'starship-catch-fittings', deploy: null };
  };

  const buildRecoveryMechanism = (record) => {
    if (record.kind === 'shipCatchFitting') return buildShipCatchFitting();
    if (record.kind === 'catchFittingOnVehicle' || record.capabilities?.towerCatch) return buildCatchFittings();
    return buildLandingLeg();
  };

  // ---------------------------------------------------------------------------
  // rcsArrangement — cold-gas N2 interstage pods & upper-stage ring ACS

  const buildRcsArrangement = (record) => {
    const group = new THREE.Group();
    group.name = 'model-rcs-arrangement';
    const coldGas = record.kind === 'cornerPods' || Boolean(record.capabilities?.coldGas);
    const hull = mat({ color: 0x2b3440, roughness: 0.5, metalness: 0.66 });
    const hullDark = mat({ color: 0x171d26, roughness: 0.56, metalness: 0.55 });
    const steel = mat({ color: 0xb8c3d0, roughness: 0.32, metalness: 0.85 });
    const podMat = mat({ color: 0x77828f, roughness: 0.4, metalness: 0.78 });
    const nozzle = mat({ color: 0x56606d, roughness: 0.34, metalness: 0.86 });
    const cyan = mat({ color: 0x35d6ff, roughness: 0.38, metalness: 0.5 });
    const orange = mat({ color: 0xff9248, roughness: 0.45, metalness: 0.4 });
    const ringR = coldGas ? 1.35 : 1.15;
    const ringH = coldGas ? 2.3 : 1.7;

    cyl(group, ringR, ringR, ringH, 40, hull, 0, ringH / 2 + 0.08, 0, 'rcs-hull-ring', { openEnded: true });
    for (const y of [0.13, ringH / 2 + 0.08, ringH + 0.03]) {
      cyl(group, ringR + 0.035, ringR + 0.035, 0.12, 40, hullDark, 0, y, 0, 'rcs-ring-flange');
    }
    cyl(group, ringR * 0.98, ringR * 0.98, 0.06, 36, hullDark, 0, ringH / 2 + 0.08, 0, 'rcs-hull-backplate');

    for (let k = 0; k < 4; k += 1) {
      const az = deg(k * 90 + 45);
      const holder = new THREE.Group();
      holder.name = coldGas ? 'rcs-n2-pod' : 'rcs-upper-stage-pod';
      holder.rotation.y = -az;
      const px = ringR + 0.14;
      const py = ringH * 0.56;
      group.add(holder);
      if (coldGas) {
        // Machined interstage fairing blister + twin cold-gas nozzles + N2 bottle.
        box(holder, 0.54, 0.92, 0.62, podMat, px, py, 0, 'n2-pod-blister');
        box(holder, 0.24, 1.18, 0.42, steel, px - 0.16, py, 0, 'n2-pod-backplate');
        box(holder, 0.42, 0.14, 0.5, cyan, px + 0.1, py + 0.5, 0, 'n2-pod-cyan-band');
        sph(holder, 0.2, steel, px - 0.05, py - 0.34, 0.2, 'n2-pod-gas-bottle');
        sph(holder, 0.2, steel, px - 0.05, py - 0.34, -0.2, 'n2-pod-gas-bottle');
        for (const zOff of [-0.17, 0.17]) {
          const n = cyl(holder, 0.045, 0.105, 0.3, 12, nozzle, px + 0.42, py + 0.1, zOff, 'n2-pod-nozzle', { rot: { z: -Math.PI / 2 } });
          n.rotation.z = -Math.PI / 2;
          cyl(holder, 0.07, 0.07, 0.12, 10, orange, px + 0.28, py + 0.1, zOff, 'n2-pod-valve', { rot: { z: -Math.PI / 2 } }).rotation.z = -Math.PI / 2;
        }
        cyl(holder, 0.03, 0.03, 0.54, 8, steel, px + 0.08, py + 0.52, 0, 'n2-pod-feed-line');
      } else {
        // Upper-stage 4-nozzle reaction-control quad.
        box(holder, 0.5, 0.48, 0.78, podMat, px, py, 0, 'rcs-quad-body');
        box(holder, 0.3, 0.58, 1.02, steel, px - 0.1, py, 0, 'rcs-quad-mount');
        const nozzles = [
          [px + 0.38, py + 0.1, 0.2, 'x'], [px + 0.38, py - 0.12, -0.2, 'x'],
          [px + 0.16, py + 0.34, 0.32, 'y'], [px + 0.16, py - 0.34, -0.32, 'y'],
        ];
        for (const [nx, ny, nz, axis] of nozzles) {
          const n = cyl(holder, 0.035, 0.085, 0.24, 10, nozzle, nx, ny, nz, 'rcs-quad-nozzle');
          if (axis === 'x') n.rotation.z = -Math.PI / 2;
          else n.rotation.x = nz > 0 ? Math.PI / 2 : -Math.PI / 2;
          cyl(holder, 0.055, 0.055, 0.1, 8, cyan, nx, ny, nz, 'rcs-quad-valve');
        }
        sph(holder, 0.18, steel, px - 0.06, py + 0.02, 0.35, 'rcs-quad-propellant-sphere');
        sph(holder, 0.18, steel, px - 0.06, py + 0.02, -0.35, 'rcs-quad-propellant-sphere');
      }
    }
    // Internal diaphragm / truss ring visible inside the open hull collar.
    for (let k = 0; k < 4; k += 1) {
      const a = deg(k * 90 + 45);
      segment(group, Math.cos(a) * ringR * 0.96, 0.2, Math.sin(a) * ringR * 0.96, 0, ringH * 0.55, 0, 0.07, hullDark, 'rcs-internal-truss');
    }
    cyl(group, ringR * 0.4, ringR * 0.56, ringH * 0.72, 20, hullDark, 0, ringH * 0.55, 0, 'rcs-central-tank');
    box(group, ringR * 2.5, 0.14, ringR * 1.4, hullDark, 0, 0.06, 0, 'rcs-display-stand');
    const view = { radius: coldGas ? 5.8 : 5.2, targetY: ringH * 0.58, targetX: 0 };
    return {
      group, view, key: coldGas ? 'cold-gas-n2-interstage' : 'upper-stage-rcs', deploy: null,
    };
  };

  // ---------------------------------------------------------------------------
  // thruster — Rao parabolic bell + regen bands + turbopump scaled from exitØ

  const buildThruster = (record) => {
    const group = new THREE.Group();
    group.name = 'model-thruster';
    const kind = record.kind;
    const nameLower = String(record.displayName ?? '').toLowerCase();
    const vacuumish = nameLower.includes('vacuum') || nameLower.includes('mvac') || /\bvac\b/.test(nameLower);
    let exitD = schemaValue(record, 'exitDiameter');
    if (!isNum(exitD) || exitD <= 0) {
      // Catalog entries without a resolved exit area fall back to representative class dimensions.
      if (kind === 'rp1-lox') exitD = vacuumish ? 3.3 : 0.92;
      else if (kind === 'ch4-lox') exitD = vacuumish ? 2.4 : 1.3;
      else exitD = 0.14;
    }
    const exitR = exitD / 2;
    const coldGas = kind !== 'rp1-lox' && kind !== 'ch4-lox';
    const baseY = coldGas ? 0.14 : 0.28;
    const throatFactor = kind === 'ch4-lox' ? (vacuumish ? 0.12 : 0.18) : kind === 'rp1-lox' ? (vacuumish ? 0.09 : 0.25) : 0.34;
    const rThroat = Math.max(0.012, exitR * throatFactor);
    const length = Math.max(0.16, (0.8 * (exitR - rThroat)) / Math.tan((15 * Math.PI) / 180));
    const mats = makeBellMaterials(kind);
    const chamberY = baseY + length;
    // The powerhead is the same size on sea-level and vacuum variants; only the bell grows.
    const headR = kind === 'rp1-lox' ? 0.46 : kind === 'ch4-lox' ? 0.65 : exitR;
    const headLength = vacuumish ? headR * 2.3 : length;
    const chamberR = Math.max(0.05, headR * 0.44);
    const chamberH = Math.max(0.14, headLength * 0.24);

    // Display stand ring under the exit plane.
    cyl(group, Math.max(0.1, exitR * 0.92), Math.max(0.12, exitR * 1.02), 0.1, 28, mat({ color: 0x3b4654, roughness: 0.46, metalness: 0.74 }), 0, 0.05, 0, 'thruster-display-stand');
    cyl(group, exitR * 1.08, exitR * 1.08, 0.05, 28, mat({ color: 0x232b36, roughness: 0.5, metalness: 0.6 }), 0, 0.11, 0, 'thruster-stand-ring');

    // Rao-style parabolic nozzle bell (wide exit below, narrow throat above).
    addNozzleBell(group, 0, baseY, 0, exitR, length, mats.outer, mats.inner, 'thruster-rao-bell', throatFactor);
    // Regenerative cooling bands wrapped around the bell.
    for (const t of [0.14, 0.3, 0.46, 0.62, 0.76]) {
      const rAt = raoRadius(rThroat, exitR, length, (1 - t) * length);
      const bandH = Math.max(0.018, length * 0.018);
      cyl(group, rAt + 0.008, rAt + 0.008, bandH, 32, mats.band, 0, baseY + t * length, 0, 'thruster-regen-band');
    }
    // Injector / combustion chamber + throat interface.
    cyl(group, chamberR, rThroat * 1.35, chamberH, 22, mats.plumbing, 0, chamberY + chamberH / 2, 0, 'thruster-combustion-chamber');
    sph(group, chamberR * 1.04, mats.plumbing, 0, chamberY + chamberH + chamberR * 0.38, 0, 'thruster-injector-dome');
    cyl(group, chamberR * 1.25, chamberR * 1.25, Math.max(0.05, chamberH * 0.18), 22, mats.band, 0, chamberY + chamberH * 0.84, 0, 'thruster-chamber-band');
    // Gimbal ring + actuators (bigger vacuum/extendable bells get deeper gimbal block).
    const gimbalY = chamberY + chamberH + chamberR * 0.95;
    cyl(group, chamberR * 1.5, chamberR * 1.5, Math.max(0.07, chamberH * 0.16), 20, mats.plumbing, 0, gimbalY, 0, 'thruster-gimbal-ring');
    // Turbopump / gas-generator silhouette + plumbing.
    const pumpR = Math.max(0.06, headR * 0.22);
    const pumpX = -(chamberR + pumpR * 1.15);
    const pumpH = Math.max(0.18, headLength * 0.28);
    const pumpY = chamberY + chamberH * 0.55;
    cyl(group, pumpR, pumpR * 1.08, pumpH, 16, mats.plumbing, pumpX, pumpY, 0, 'thruster-turbopump-housing');
    sph(group, pumpR * 1.12, mats.plumbing, pumpX, pumpY + pumpH * 0.5, 0, 'thruster-turbopump-cap');
    sph(group, pumpR * 0.92, mats.outer, pumpX, pumpY - pumpH * 0.52, 0, 'thruster-gas-generator');
    cyl(group, pumpR * 0.58, pumpR * 0.58, pumpH * 0.42, 12, mats.band, pumpX, pumpY + pumpH * 0.84, 0, 'thruster-pump-turbine');
    // Feed ducts into the injector dome and chamber.
    segment(group, pumpX + pumpR * 0.7, pumpY + pumpH * 0.35, 0, -chamberR * 0.75, chamberY + chamberH + chamberR * 0.3, 0, Math.max(0.025, pumpR * 0.42), mats.plumbing, 'thruster-feed-duct');
    segment(group, pumpX + pumpR * 0.7, pumpY - pumpH * 0.3, 0, -chamberR * 0.9, chamberY + chamberH * 0.35, 0, Math.max(0.025, pumpR * 0.38), mats.plumbing, 'thruster-gg-duct');
    segment(group, -chamberR * 0.2, gimbalY + 0.02, 0, pumpX * 0.45, pumpY + pumpH * 0.95, 0, Math.max(0.018, pumpR * 0.3), mats.band, 'thruster-pump-drive-shaft');
    // Gimbal actuator struts down to the chamber shoulder.
    const actLen = Math.max(0.12, chamberH * 0.55);
    for (const side of [-1, 1]) {
      segment(
        group,
        side * chamberR * 1.25, gimbalY + 0.02, chamberR * 0.4,
        side * chamberR * 0.95, gimbalY - actLen, chamberR * 0.3,
        Math.max(0.018, chamberR * 0.13), mats.band, 'thruster-gimbal-actuator',
      );
    }
    // A cold-gas thruster has no turbopump, gas generator or pump plumbing.
    if (coldGas) {
      for (const part of [...group.children]) if (/pump|gas-generator|gg-duct|feed-duct/.test(part.name)) group.remove(part);
    }
    const totalH = gimbalY + chamberR;
    const view = {
      radius: Math.max(2.4, totalH * 2.05, exitD * 2.9),
      targetY: baseY + length * 0.56,
      targetX: -exitR * 0.25,
    };
    return { group, view, key: `thruster-${kind}${vacuumish ? '-vac' : ''}`, deploy: null };
  };

  // ---------------------------------------------------------------------------
  // fuel — twin-chamber cryogenic propellant sample pod

  const buildFuel = (record) => {
    const group = new THREE.Group();
    group.name = 'model-fuel-pod';
    const fuelLabel = labelText(record, 0);
    const oxLabel = labelText(record, 1);
    const tintFor = (label, fallback) => {
      const text = String(label).toLowerCase();
      if (text.includes('rp-1') || text.includes('kerosene')) return 0xc98a3a;
      if (text.includes('methane') || text.includes('ch4') || text.includes('lch4')) return 0x4fc7b4;
      if (text.includes('hydrogen') || text.includes('lh2')) return 0xa8dcff;
      if (text.includes('nitrogen') || text.includes('n2')) return 0xa9c2d8;
      if (text.includes('hydrazine')) return 0xb7c9dc;
      if (text.includes('oxygen') || text.includes('lox')) return 0x8fd2ff;
      return fallback;
    };
    const oxIsNone = oxLabel.includes('none') || oxLabel.includes('no ');
    const fuelColor = tintFor(fuelLabel, 0x8fd2ff);
    const oxColor = oxIsNone ? 0x9fb4c8 : tintFor(oxLabel, 0x8fd2ff);
    const fuelMat = mat({ color: fuelColor, roughness: 0.3, metalness: 0.48, ...doubleSide });
    const oxMat = mat({ color: oxColor, roughness: 0.3, metalness: 0.48, ...doubleSide });
    const frostMat = mat({ color: 0xeef8ff, roughness: 0.94, metalness: 0.02, emissive: 0x1a3642, emissiveIntensity: 0.22 });
    const frameMat = mat({ color: 0x3f4a58, roughness: 0.46, metalness: 0.78 });
    const pipeMat = mat({ color: 0xb6c3d1, roughness: 0.3, metalness: 0.86 });
    const darkMat = mat({ color: 0x171d26, roughness: 0.6, metalness: 0.42 });
    const brassMat = mat({ color: 0xbf8c4e, roughness: 0.34, metalness: 0.88 });

    const tankR = 0.52;
    const dome = 0.3;
    const cylH = 1.55;
    const baseY = 0.5;
    const tankProfile = () => {
      const pts = [[0.012, 0]];
      const steps = 6;
      for (let i = 1; i <= steps; i += 1) {
        const a = -Math.PI / 2 + (Math.PI / 2) * (i / steps);
        pts.push([tankR * Math.cos(a), dome + dome * Math.sin(a)]);
      }
      pts.push([tankR, dome + cylH]);
      for (let i = 1; i <= steps; i += 1) {
        const a = (Math.PI / 2) * (i / steps);
        pts.push([tankR * Math.cos(a), dome + cylH + dome * Math.sin(a)]);
      }
      pts.push([0.012, dome + cylH + dome * 2]);
      return pts;
    };
    const profile = tankProfile();
    const tankH = dome * 2 + cylH;
    const tankX = 0.66;
    const tanks = [
      { x: -tankX, material: fuelMat, name: 'fuel-sight-tank' },
      { x: tankX, material: oxMat, name: 'oxidizer-sight-tank' },
    ];
    for (const tank of tanks) {
      lathe(group, profile, 30, tank.material, tank.x, baseY, 0, tank.name);
      // Metal end collars + frost rings + sight gauge strip.
      for (const yFrac of [0.03, 0.97]) {
        cyl(group, tankR + 0.016, tankR + 0.016, 0.065, 28, frameMat, tank.x, baseY + tankH * yFrac, 0, 'fuel-tank-collar');
      }
      for (const yFrac of [0.26, 0.48, 0.7]) {
        cyl(group, tankR + 0.008, tankR + 0.008, 0.075, 28, frostMat, tank.x, baseY + tankH * yFrac, 0, 'fuel-frost-ring');
      }
      box(group, 0.05, cylH * 0.82, 0.035, frostMat, tank.x + tankR + 0.012, baseY + tankH * 0.5, 0, 'fuel-sight-gauge');
      // Vertical fill line on the inner face.
      cyl(group, 0.035, 0.035, tankH * 0.9, 10, pipeMat, tank.x + (tank.x < 0 ? tankR * 0.72 : -tankR * 0.72), baseY + tankH * 0.5, 0.26, 'fuel-fill-line');
    }
    // Structural skid frame + cradle rings.
    box(group, 2.5, 0.16, 1.15, frameMat, 0, 0.1, 0, 'fuel-skid-base');
    for (const x of [-1.05, 0, 1.05]) {
      box(group, 0.12, 0.2, 1.3, frameMat, x, 0.14, 0, 'fuel-skid-cross-member');
    }
    for (const x of [-tankX, tankX]) {
      for (const z of [-0.62, 0.62]) {
        box(group, 0.1, 0.56, 0.1, frameMat, x, 0.38, z * 0.8, 'fuel-cradle-post');
      }
      box(group, 1.06, 0.1, 0.12, frameMat, x, 0.56, 0.76, 'fuel-cradle-brace');
    }
    // Cross-feed manifold, valves and vent stack.
    cyl(group, 0.07, 0.07, 0.68, 14, pipeMat, -0.66, 1.1, 0.58, 'fuel-feed-manifold');
    cyl(group, 0.07, 0.07, 0.68, 14, pipeMat, 0.66, 1.1, 0.58, 'fuel-feed-manifold');
    cyl(group, 0.06, 0.06, 1.36, 14, pipeMat, 0, 1.1, 0.58, 'fuel-cross-feed-manifold', { rot: { z: Math.PI / 2 } }).rotation.z = Math.PI / 2;
    box(group, 0.34, 0.28, 0.26, brassMat, 0, 0.48, 0.58, 'fuel-valve-manifold');
    sph(group, 0.14, frostMat, -0.24, 0.62, 0.58, 'fuel-valve-actuator');
    sph(group, 0.14, frostMat, 0.24, 0.62, 0.58, 'fuel-valve-actuator');
    cyl(group, 0.05, 0.035, 0.62, 12, darkMat, 0, 0.76, -0.55, 'fuel-vent-stack');
    cyl(group, 0.18, 0.18, 0.1, 16, frameMat, 0, 1.1, -0.55, 'fuel-vent-flange');
    // Small pressurant spheres tucked between the tanks.
    sph(group, 0.18, pipeMat, 0, baseY + tankH * 0.42, 0, 'fuel-pressurant-sphere');
    sph(group, 0.18, pipeMat, 0, baseY + tankH * 0.72, 0, 'fuel-pressurant-sphere');
    const totalH = baseY + tankH;
    const view = { radius: 5.6, targetY: totalH * 0.55, targetX: 0 };
    return { group, view, key: 'fuel-sample-pod', deploy: null };
  };

  // ---------------------------------------------------------------------------
  // metal — PBR sphere + chamfered structural coupon with material finish

  const buildMetal = (record) => {
    const group = new THREE.Group();
    group.name = 'model-material-sample';
    const key = `${record.id ?? ''} ${record.displayName ?? ''}`.toLowerCase();
    let finish;
    if (key.includes('al-li') || key.includes('aluminum') || key.includes('2195')) {
      finish = { color: 0xbcc6d0, roughness: 0.28, metalness: 0.88, accent: 0xdfe7f0, weave: null };
    } else if (key.includes('carbon') || key.includes('epoxy') || key.includes('im7')) {
      finish = { color: 0x111419, roughness: 0.56, metalness: 0.16, accent: 0x2a3039, weave: 'carbon' };
    } else if (key.includes('titanium')) {
      finish = { color: 0x68717e, roughness: 0.46, metalness: 0.84, accent: 0x8e98a6, weave: null };
    } else if (key.includes('304l') || key.includes('stainless')) {
      finish = { color: 0xdce4ee, roughness: 0.22, metalness: 0.94, accent: 0xf2f7fc, weave: null };
    } else if (key.includes('inconel') || key.includes('718')) {
      finish = { color: 0x9d927f, roughness: 0.38, metalness: 0.86, accent: 0xc0b49d, weave: null };
    } else if (key.includes('li-900') || key.includes('silica') || key.includes('tile')) {
      finish = { color: 0x15181d, roughness: 0.94, metalness: 0.02, accent: 0x2a2f37, weave: 'tiles' };
    } else {
      finish = { color: 0x8e98a6, roughness: 0.4, metalness: 0.8, accent: 0xb4bec9, weave: null };
    }
    const finishMat = mat({ color: finish.color, roughness: finish.roughness, metalness: finish.metalness });
    const accentMat = mat({ color: finish.accent, roughness: Math.min(0.8, finish.roughness + 0.12), metalness: Math.max(0.08, finish.metalness - 0.16) });
    const plinthMat = mat({ color: 0x1a212b, roughness: 0.72, metalness: 0.35 });
    const trimMat = mat({ color: 0x35d6ff, roughness: 0.4, metalness: 0.4, emissive: 0x0a2a33, emissiveIntensity: 0.5 });
    const steelMat = mat({ color: 0x55606d, roughness: 0.42, metalness: 0.78 });

    cyl(group, 2.15, 2.25, 0.14, 40, plinthMat, 0, 0.07, 0, 'material-display-plinth');
    cyl(group, 2.02, 2.02, 0.025, 40, trimMat, 0, 0.145, 0, 'material-plinth-trim');
    // PBR sphere on a raised ring pedestal.
    cyl(group, 0.54, 0.64, 0.22, 28, steelMat, -0.98, 0.25, 0, 'material-sphere-pedestal');
    cyl(group, 0.44, 0.5, 0.1, 24, accentMat, -0.98, 0.39, 0, 'material-sphere-collar');
    const sphere = sph(group, 0.86, finishMat, -0.98, 1.32, 0, 'material-pbr-sphere', 36, 24);
    // Chamfered structural coupon tilted for inspection.
    const coupon = addMesh(group, chamferedSlabGeometry(1.62, 1.06, 0.2, 0.12), finishMat, 1.02, 0.76, 0, 'material-chamfered-coupon');
    coupon.rotation.y = -0.28;
    coupon.rotation.x = -0.78;
    box(group, 0.3, 0.62, 0.26, steelMat, 1.02, 0.42, 0, 'material-coupon-stand');
    box(group, 1.22, 0.08, 0.2, accentMat, 1.02, 0.42, 0, 'material-coupon-stand-foot');
    // Surface finish cues on the coupon face: brushed lines, carbon weave or tile seams.
    const faceY = 0.12;
    if (finish.weave === 'carbon') {
      const weaveMat = mat({ color: 0x303742, roughness: 0.62, metalness: 0.18 });
      for (let i = -2; i <= 2; i += 1) {
        box(coupon, 1.35, 0.012, 0.035, weaveMat, 0, faceY, i * 0.18, 'material-carbon-weave');
        box(coupon, 0.035, 0.012, 0.9, weaveMat, i * 0.27, faceY + 0.004, 0, 'material-carbon-weave');
      }
    } else if (finish.weave === 'tiles') {
      const seamMat = mat({ color: 0x343a43, roughness: 0.96, metalness: 0.02 });
      for (let i = -2; i <= 2; i += 1) {
        box(coupon, 1.38, 0.016, 0.022, seamMat, 0, faceY, i * 0.18, 'material-tile-seam');
        box(coupon, 0.022, 0.016, 0.92, seamMat, i * 0.27, faceY, 0, 'material-tile-seam');
      }
    } else {
      const brushMat = mat({ color: finish.accent, roughness: Math.min(0.8, finish.roughness + 0.08), metalness: finish.metalness });
      for (let i = -2; i <= 2; i += 1) {
        box(coupon, 1.32, 0.012, 0.012, brushMat, 0, faceY, i * 0.17, 'material-brushed-finish-line');
      }
    }
    // Edge chamfer highlight strips.
    const abs = Math.abs(coupon.rotation.y);
    void abs;
    box(group, 0.16, 0.05, 0.1, accentMat, -1.66, 1.32, 0, 'material-sphere-bead');
    const view = { radius: 5.7, targetY: 1.05, targetX: 0 };
    return { group, view, key: 'material-sample', deploy: null, sphere, coupon };
  };

  // ---------------------------------------------------------------------------
  // payloadSpace — 5.2 m clamshell fairing & Block 5 composite interstage sleeve

  const buildFairing = (record) => {
    const group = new THREE.Group();
    group.name = 'model-payload-fairing';
    const diameter = parseFrameNumber(record, /outer diameter|diameter/i, 5.2);
    const cylinderLength = parseFrameNumber(record, /cylinder length/i, 6.5);
    const ogiveLength = parseFrameNumber(record, /ogive length/i, 6.6);
    const radius = diameter / 2;
    const boatTailH = cylinderLength * FAIRING_SPEC.boatTailMaxCylinderFraction;
    const boatTailR = radius * FAIRING_SPEC.boatTailRadiusFactor;
    const totalH = cylinderLength + ogiveLength;
    const shellProfile = () => {
      const pts = [];
      const tailSteps = 10;
      for (let i = 0; i <= tailSteps; i += 1) {
        const t = i / tailSteps;
        pts.push([boatTailR + (radius - boatTailR) * Math.pow(t, 0.7), t * boatTailH]);
      }
      for (let i = 1; i <= 6; i += 1) {
        pts.push([radius, boatTailH + ((cylinderLength - boatTailH) * i) / 6]);
      }
      const ogiveR = (radius * radius + ogiveLength * ogiveLength) / (2 * radius);
      const noseSteps = 26;
      for (let i = 1; i <= noseSteps; i += 1) {
        const yn = (ogiveLength * i) / noseSteps;
        const r = Math.sqrt(Math.max(0, ogiveR * ogiveR - yn * yn)) - (ogiveR - radius);
        pts.push([Math.max(0.004, r), cylinderLength + yn]);
      }
      return pts;
    };
    const profile = shellProfile();
    const white = mat({ color: 0xe7edf4, roughness: 0.34, metalness: 0.18, ...doubleSide });
    const whiteInner = mat({ color: 0xcbd4de, roughness: 0.46, metalness: 0.16, ...doubleSide });
    const seamMat = mat({ color: 0x8d98a6, roughness: 0.4, metalness: 0.55 });
    const darkMat = mat({ color: 0x242c37, roughness: 0.56, metalness: 0.5 });
    const goldMat = mat({ color: 0xc79f52, roughness: 0.35, metalness: 0.72 });
    const panelMat = mat({ color: 0x1f4e8a, roughness: 0.42, metalness: 0.52 });

    // Base boat-tail adapter ring.
    cyl(group, boatTailR * 1.02, boatTailR * 1.05, 0.16, 36, darkMat, 0, 0.08, 0, 'fairing-boat-tail-ring');
    cyl(group, boatTailR * 1.28, boatTailR * 1.28, 0.08, 36, seamMat, 0, 0.02, 0, 'fairing-separation-ring');

    // Two clamshell halves (phi 0..π covers +X half; π..2π covers -X half).
    const halfA = new THREE.Group();
    halfA.name = 'fairing-half-port';
    const halfB = new THREE.Group();
    halfB.name = 'fairing-half-starboard';
    group.add(halfA, halfB);
    lathe(halfA, profile, 28, white, 0, 0.12, 0, 'fairing-clamshell-half', 0, Math.PI);
    lathe(halfB, profile, 28, white, 0, 0.12, 0, 'fairing-clamshell-half', Math.PI, Math.PI);
    // Inner liner slightly inset for visible wall thickness when split.
    const innerProfile = profile.map(([r, y]) => [Math.max(0.003, r - 0.035), y]);
    lathe(halfA, innerProfile, 22, whiteInner, 0, 0.12, 0, 'fairing-inner-liner', 0, Math.PI);
    lathe(halfB, innerProfile, 22, whiteInner, 0, 0.12, 0, 'fairing-inner-liner', Math.PI, Math.PI);
    // Longitudinal seam rails + horizontal separation flange bands.
    for (const half of [halfA, halfB]) {
      box(half, 0.09, cylinderLength * 0.92, 0.09, seamMat, 0, 0.12 + boatTailH + (cylinderLength - boatTailH) * 0.48, radius * 0.985, 'fairing-longitudinal-seam');
      box(half, 0.09, cylinderLength * 0.92, 0.09, seamMat, 0, 0.12 + boatTailH + (cylinderLength - boatTailH) * 0.48, -radius * 0.985, 'fairing-longitudinal-seam');
      cyl(half, radius + 0.014, radius + 0.014, 0.12, 28, seamMat, 0, 0.12 + cylinderLength, 0, 'fairing-cyl-ogive-joint', {
        openEnded: true, thetaStart: half === halfA ? 0 : Math.PI, thetaLength: Math.PI,
      });
      box(half, 0.16, 0.16, 0.16, darkMat, radius * 0.98, 0.12 + boatTailH + 1.2, 0, 'fairing-vent-port');
    }
    // Payload inside (spacecraft bus + solar wings) revealed by the split demo.
    cyl(group, radius * 0.34, radius * 0.42, 0.62, 24, darkMat, 0, 0.12 + boatTailH + 0.32, 0, 'fairing-payload-adapter');
    const payload = new THREE.Group();
    payload.name = 'fairing-payload-spacecraft';
    payload.position.set(0, 0.12 + boatTailH + 1.35, 0);
    group.add(payload);
    box(payload, 1.35, 2.0, 1.35, goldMat, 0, 0, 0, 'payload-bus');
    box(payload, 1.5, 0.16, 1.5, darkMat, 0, -1.08, 0, 'payload-bus-base-ring');
    cyl(payload, 0.26, 0.34, 0.34, 18, seamMat, 0, 1.18, 0, 'payload-antenna-mast');
    for (const side of [-1, 1]) {
      box(payload, 1.65, 1.7, 0.08, panelMat, side * 1.82, 0.05, 0, 'payload-solar-wing');
      box(payload, 1.65, 0.06, 0.12, goldMat, side * 1.82, 0.05, 0, 'payload-solar-spine');
      box(payload, 0.45, 0.1, 0.1, seamMat, side * 0.86, 0.05, 0, 'payload-solar-boom');
      for (let i = -1; i <= 1; i += 1) {
        box(payload, 1.6, 0.025, 0.09, goldMat, side * 1.82, 0.05 + i * 0.55, 0, 'payload-solar-cell-line');
      }
    }
    // Minimal launch pedestal under the fairing.
    cyl(group, boatTailR * 1.8, boatTailR * 2.05, 0.16, 30, darkMat, 0, -0.04, 0, 'fairing-test-pedestal');

    const apply = (progress) => {
      const p = clamp(progress, 0, 1);
      halfA.position.x = p * radius * 1.28;
      halfA.rotation.z = -p * 0.24;
      halfB.position.x = -p * radius * 1.28;
      halfB.rotation.z = p * 0.24;
      payload.visible = true;
    };
    apply(0);
    const view = { radius: Math.max(15, totalH * 1.95), targetY: totalH * 0.5, targetX: 0 };
    return {
      group, view, key: 'clamshell-fairing-5m2',
      deploy: { canonical: 0, duration: COMPONENT_DEPLOY_SECONDS.fairing, apply, capacity: true },
    };
  };

  const buildInterstageSleeve = () => {
    const group = new THREE.Group();
    group.name = 'model-interstage-sleeve';
    const hullRadius = 1.83;
    const radius = hullRadius * INTERSTAGE_SPEC.sleeveRadiusFactor;
    const length = Math.max(4, INTERSTAGE_SPEC.visualMinLengthM);
    const carbon = mat({ color: 0x14181e, roughness: 0.52, metalness: 0.22 });
    const carbonLight = mat({ color: 0x252c35, roughness: 0.46, metalness: 0.28 });
    const carbonInner = mat({ color: 0x0d1116, roughness: 0.62, metalness: 0.16, ...doubleSide });
    const flange = mat({ color: 0x5a6573, roughness: 0.42, metalness: 0.82 });
    const steel = mat({ color: 0xb9c5d2, roughness: 0.32, metalness: 0.88 });
    const orange = mat({ color: 0xff7a2f, roughness: 0.48, metalness: 0.34 });
    const baseY = 0.18;

    // Outer carbon/epoxy cylinder + inner liner and flange rings.
    cyl(group, radius, radius, length, 44, carbon, 0, baseY + length / 2, 0, 'interstage-composite-sleeve', { openEnded: true });
    cyl(group, radius - 0.06, radius - 0.06, length - 0.08, 36, carbonInner, 0, baseY + length / 2, 0, 'interstage-inner-liner', { openEnded: true });
    for (let i = 0; i < 5; i += 1) {
      const y = baseY + (length * i) / 4;
      cyl(group, radius + 0.025, radius + 0.025, 0.12, 44, i === 0 || i === 4 ? flange : carbonLight, 0, y, 0, 'interstage-ring-frame');
      if (i === 0 || i === 4) {
        cyl(group, radius + 0.06, radius + 0.06, 0.08, 44, flange, 0, y, 0, 'interstage-mating-flange');
      }
    }
    // Vertical composite stringers + subtle weave bands.
    for (let k = 0; k < 12; k += 1) {
      const a = (Math.PI * 2 * k) / 12;
      box(group, 0.07, length * 0.9, 0.05, carbonLight, Math.cos(a) * (radius + 0.012), baseY + length / 2, Math.sin(a) * (radius + 0.012), 'interstage-stringer', { y: -a });
    }
    for (let k = 0; k < 4; k += 1) {
      const y = baseY + length * (0.2 + k * 0.2);
      cyl(group, radius + 0.004, radius + 0.004, 0.035, 44, carbonLight, 0, y, 0, 'interstage-weave-band', { openEnded: true });
    }
    // Stage-separation pneumatic pusher rings (upper + lower rows).
    const pusherRows = [baseY + 0.24, baseY + length - 0.24];
    for (const y of pusherRows) {
      for (let k = 0; k < 8; k += 1) {
        const a = (Math.PI * 2 * k) / 8 + Math.PI / 8;
        const px = Math.cos(a) * (radius + 0.13);
        const pz = Math.sin(a) * (radius + 0.13);
        const holder = new THREE.Group();
        holder.position.set(px, y, pz);
        holder.rotation.y = -a;
        group.add(holder);
        box(holder, 0.2, 0.32, 0.24, flange, 0, 0, 0, 'interstage-pusher-body');
        cyl(holder, 0.06, 0.075, 0.16, 12, steel, 0.16, 0, 0, 'interstage-pusher-ram', { rot: { z: -Math.PI / 2 } }).rotation.z = -Math.PI / 2;
        box(holder, 0.12, 0.16, 0.19, orange, 0.08, 0.1, 0, 'interstage-pusher-collar');
      }
    }
    // Cold-gas / grid-fin actuator pod at the SSOT station near the forward flange.
    const podAz = deg(90);
    const podY = baseY + Math.max(0.3, length - INTERSTAGE_SPEC.actuatorPodZ);
    const pod = new THREE.Group();
    pod.name = 'interstage-actuator-pod';
    pod.position.set(0, podY, 0);
    pod.rotation.y = -podAz;
    group.add(pod);
    box(pod, 0.34, 0.82, 0.58, carbonLight, radius + 0.16, 0, 0, 'interstage-actuator-pod-fairing');
    box(pod, 0.48, 0.14, 0.48, flange, radius + 0.18, 0.46, 0, 'interstage-actuator-pod-cap');
    cyl(pod, 0.14, 0.14, 0.5, 16, steel, radius + 0.28, -0.08, 0, 'interstage-actuator-pod-housing', { rot: { z: Math.PI / 2 } }).rotation.z = Math.PI / 2;
    sph(pod, 0.12, orange, radius + 0.34, -0.42, 0.22, 'interstage-actuator-pod-port');
    // V3 / Block 5 folded grid-fin root stub on the pod.
    box(pod, 0.95, 0.1, 0.16, steel, radius + 0.62, 0.5, 0, 'interstage-grid-fin-root-frame');
    box(pod, 0.95, 0.1, 0.16, steel, radius + 0.62, 0.94, 0, 'interstage-grid-fin-root-frame');
    box(pod, 0.1, 0.52, 0.16, steel, radius + 1.07, 0.72, 0, 'interstage-grid-fin-root-frame');
    for (let i = 1; i <= 2; i += 1) {
      box(pod, 0.9, 0.045, 0.1, steel, radius + 0.62, 0.5 + (0.44 * i) / 3, 0, 'interstage-grid-fin-root-rib');
    }
    box(group, radius * 2.6, 0.16, radius * 1.7, carbonInner, 0, 0.08, 0, 'interstage-display-stand');
    const view = { radius: Math.max(11, length * 2.05), targetY: baseY + length * 0.5, targetX: 0 };
    return { group, view, key: 'composite-interstage-sleeve', deploy: null };
  };

  const buildPayloadSpace = (record) => {
    const sleeve = record.kind === 'compositeSleeve' || Boolean(record.capabilities?.stageSeparation);
    return sleeve ? buildInterstageSleeve() : buildFairing(record);
  };

  // ---------------------------------------------------------------------------
  // generic fallback model (unknown category / malformed record)

  const buildFallback = () => {
    const group = new THREE.Group();
    group.name = 'model-generic-component';
    const body = mat({ color: 0x77828f, roughness: 0.42, metalness: 0.75 });
    const trim = mat({ color: 0x35d6ff, roughness: 0.4, metalness: 0.4 });
    box(group, 1.4, 1.4, 1.4, body, 0, 0.85, 0, 'generic-component-core');
    for (const y of [0.38, 1.32]) {
      box(group, 1.62, 0.1, 1.62, trim, 0, y, 0, 'generic-component-band');
    }
    cyl(group, 1.1, 1.18, 0.12, 28, body, 0, 0.06, 0, 'generic-component-stand');
    return { group, view: { radius: 4.6, targetY: 0.9, targetX: 0 }, key: 'generic-component', deploy: null };
  };

  const BUILDERS = {
    engineLayout: buildEngineLayout,
    aeroSurface: buildAeroSurface,
    recoveryMechanism: buildRecoveryMechanism,
    rcsArrangement: buildRcsArrangement,
    thruster: buildThruster,
    fuel: buildFuel,
    metal: buildMetal,
    payloadSpace: buildPayloadSpace,
  };

  /* ── interactive controls (drag orbit, wheel / pinch zoom) ─────────────── */

  const pointers = new Map();
  let dragging = false;
  let lastX = 0;
  let lastY = 0;
  let pinchDistance = 0;
  let zoomMin = DEFAULT_VIEW.radius * 0.26;
  let zoomMax = DEFAULT_VIEW.radius * 3.8;
  const attached = [];

  const onPointerDown = (event) => {
    if (!event) return;
    const id = event.pointerId ?? 0;
    pointers.set(id, { x: event.clientX ?? 0, y: event.clientY ?? 0 });
    if (typeof canvas?.setPointerCapture === 'function') {
      try { canvas.setPointerCapture(id); } catch { /* ignore */ }
    }
    if (pointers.size === 1) {
      dragging = true;
      lastX = event.clientX ?? 0;
      lastY = event.clientY ?? 0;
    } else if (pointers.size === 2) {
      const pts = [...pointers.values()];
      pinchDistance = Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y);
    }
  };
  const onPointerMove = (event) => {
    if (!event) return;
    const id = event.pointerId ?? 0;
    if (!pointers.has(id)) return;
    const prev = pointers.get(id);
    const x = event.clientX ?? 0;
    const y = event.clientY ?? 0;
    pointers.set(id, { x, y });
    if (pointers.size === 2) {
      const pts = [...pointers.values()];
      const dist = Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y);
      if (pinchDistance > 0 && dist > 0) {
        orbit.radius = clamp(orbit.radius * (pinchDistance / dist), zoomMin, zoomMax);
        applyOrbit();
      }
      pinchDistance = dist;
      return;
    }
    if (!dragging) return;
    const dx = x - lastX;
    const dy = y - lastY;
    lastX = x;
    lastY = y;
    orbit.theta -= dx * 0.0072;
    orbit.phi = clamp(orbit.phi - dy * 0.0062, PHI_MIN, PHI_MAX);
    applyOrbit();
  };
  const onPointerUp = (event) => {
    if (!event) return;
    const id = event.pointerId ?? 0;
    pointers.delete(id);
    if (pointers.size < 2) pinchDistance = 0;
    if (pointers.size === 0) dragging = false;
    else if (pointers.size === 1) {
      const only = [...pointers.values()][0];
      dragging = true;
      lastX = only.x;
      lastY = only.y;
    }
  };
  const onWheel = (event) => {
    if (!event) return;
    if (typeof event.preventDefault === 'function') event.preventDefault();
    const delta = isNum(event.deltaY) ? event.deltaY : 0;
    orbit.radius = clamp(orbit.radius * Math.exp(delta * 0.0012), zoomMin, zoomMax);
    applyOrbit();
  };
  const listen = (target, type, handler, opts) => {
    if (!target || typeof target.addEventListener !== 'function') return;
    target.addEventListener(type, handler, opts);
    attached.push({ target, type, handler, opts });
  };
  listen(canvas, 'pointerdown', onPointerDown);
  listen(canvas, 'pointermove', onPointerMove);
  listen(canvas, 'pointerup', onPointerUp);
  listen(canvas, 'pointercancel', onPointerUp);
  listen(canvas, 'pointerleave', onPointerUp);
  listen(canvas, 'wheel', onWheel, { passive: false });

  /* ── deploy-demo animation driver ──────────────────────────────────────── */

  let deployDuration = COMPONENT_DEPLOY_SECONDS.gridFin;
  let deployOscillating = false;

  const applyDeployVisual = (progress, time, active) => {
    if (!deployDriver) return;
    try {
      deployDriver(clamp(progress, 0, 1), time, active);
    } catch { /* keep inspection stage responsive */ }
  };

  /* ── public API ────────────────────────────────────────────────────────── */

  const resetView = () => {
    orbit.theta = orbitHome.theta;
    orbit.phi = orbitHome.phi;
    orbit.radius = orbitHome.radius;
    orbit.targetX = orbitHome.targetX;
    orbit.targetY = orbitHome.targetY;
    orbit.targetZ = orbitHome.targetZ;
    zoomMin = orbitHome.radius * 0.26;
    zoomMax = orbitHome.radius * 3.8;
    applyOrbit();
    return true;
  };

  const setWireframe = (enabled) => {
    state.wireframe = Boolean(enabled);
    for (const material of modelMaterials) {
      if (material && 'wireframe' in material) material.wireframe = state.wireframe;
      else if (material) material.wireframe = state.wireframe;
    }
    return state.wireframe;
  };

  const setShowGrid = (enabled) => {
    state.showGrid = Boolean(enabled);
    gridGroup.visible = state.showGrid;
    return state.showGrid;
  };

  const setAutoSpin = (enabled) => {
    state.autoSpin = Boolean(enabled);
    return state.autoSpin;
  };

  const setDeployDemo = (enabled) => {
    state.deployDemo = Boolean(enabled);
    demoTime = 0;
    activeDemo = state.deployDemo;
    if (state.deployDemo && deployDriver) {
      if (deployOscillating) {
        state.deployProgress = 0.5;
        applyDeployVisual(0, 0, true);
      } else {
        state.deployProgress = 0;
        applyDeployVisual(0, 0, true);
      }
    } else if (!state.deployDemo && deployDriver) {
      state.deployProgress = deployCanonical;
      applyDeployVisual(deployCanonical, 0, false);
    }
    render();
    return state.deployDemo;
  };

  const setComponent = (record) => {
    if (state.disposed) return false;
    clearModel();
    state.componentId = null;
    state.category = null;
    state.kind = null;
    state.displayName = null;
    state.modelKey = null;
    state.hasModel = false;
    state.meshCount = 0;
    state.deployEnabled = false;
    state.deployDemo = false;
    state.deployProgress = 0;
    state.summary = '';
    deployDriver = null;
    deployCanonical = 0;
    deployOscillating = false;
    demoTime = 0;
    activeDemo = false;
    if (!record || typeof record !== 'object') {
      applyWireframeAll();
      render();
      return false;
    }
    const category = typeof record.category === 'string' ? record.category : 'unknown';
    const builder = BUILDERS[category] ?? buildFallback;
    let built;
    try {
      built = realisticModel(record, { THREE, mat, addMesh }) ?? builder(record);
    } catch {
      built = buildFallback();
    }
    modelRoot = built.group;
    turntable.add(modelRoot);
    state.componentId = record.id ?? null;
    state.category = category;
    state.kind = record.kind ?? null;
    state.displayName = record.displayName ?? record.id ?? null;
    state.modelKey = built.key ?? category;
    state.summary = summarizeComponentRecord(record);
    state.hasModel = true;
    state.meshCount = countMeshes(modelRoot);
    state.deployEnabled = Boolean(
      built.deploy?.capacity
        || record.capabilities?.stowable
        || record.capabilities?.aeroControl
        || record.capabilities?.fairingJettison
        || record.capabilities?.jettisonable
        || record.capabilities?.clamshell,
    );
    deployDriver = built.deploy?.apply ?? null;
    deployCanonical = built.deploy?.canonical ?? 0;
    deployOscillating = Boolean(built.deploy?.oscillating);
    deployDuration = built.deploy?.duration ?? COMPONENT_DEPLOY_SECONDS.gridFin;
    state.deployProgress = deployCanonical;
    applyDeployVisual(deployCanonical, 0, false);
    const view = built.view ?? DEFAULT_VIEW;
    orbitHome = {
      radius: isNum(view.radius) ? view.radius : DEFAULT_VIEW.radius,
      targetX: isNum(view.targetX) ? view.targetX : DEFAULT_VIEW.targetX,
      targetY: isNum(view.targetY) ? view.targetY : DEFAULT_VIEW.targetY,
      targetZ: isNum(view.targetZ) ? view.targetZ : DEFAULT_VIEW.targetZ,
      theta: isNum(view.theta) ? view.theta : 0.66,
      phi: isNum(view.phi) ? view.phi : 1.16,
    };
    turntable.rotation.y = 0;
    resetView();
    applyWireframeAll();
    gridGroup.visible = state.showGrid;
    render();
    return true;
  };

  function applyWireframeAll() {
    for (const material of modelMaterials) {
      if (material) material.wireframe = state.wireframe;
    }
  }

  const update = (dt) => {
    if (state.disposed) return false;
    const step = isNum(dt) ? clamp(dt, 0, 5) : 0;
    elapsed += step;
    if (state.autoSpin) turntable.rotation.y += step * 0.36;
    if (state.deployDemo && deployDriver) {
      activeDemo = true;
      demoTime += step;
      if (deployOscillating) {
        applyDeployVisual(0, demoTime, true);
        state.deployProgress = 0.5 + 0.5 * Math.sin((demoTime / deployDuration) * Math.PI * 2);
      } else {
        const duration = Math.max(0.1, deployDuration);
        const period = duration * 2;
        const phase = demoTime % period;
        const progress = phase < duration ? ease(phase / duration) : 1 - ease((phase - duration) / duration);
        state.deployProgress = progress;
        applyDeployVisual(progress, demoTime, true);
      }
    }
    return true;
  };

  const render = () => {
    if (state.disposed || !renderer) return false;
    renderer.render(scene, camera);
    return true;
  };

  const resize = (w, h) => {
    if (state.disposed) return false;
    if (!isNum(w) || !isNum(h) || w <= 0 || h <= 0) return false;
    width = w;
    height = h;
    camera.aspect = width / Math.max(1, height);
    if (typeof camera.updateProjectionMatrix === 'function') camera.updateProjectionMatrix();
    if (renderer && typeof renderer.setSize === 'function') renderer.setSize(width, height, false);
    return true;
  };

  const orbitBy = (dTheta, dPhi) => {
    if (state.disposed) return false;
    if (isNum(dTheta)) orbit.theta += dTheta;
    if (isNum(dPhi)) orbit.phi = clamp(orbit.phi + dPhi, PHI_MIN, PHI_MAX);
    applyOrbit();
    return true;
  };

  const zoomBy = (factor) => {
    if (state.disposed || !isNum(factor) || factor <= 0) return false;
    orbit.radius = clamp(orbit.radius * factor, zoomMin, zoomMax);
    applyOrbit();
    return true;
  };

  const getState = () => ({
    componentId: state.componentId,
    component: state.componentId,
    category: state.category,
    kind: state.kind,
    displayName: state.displayName,
    summary: state.summary,
    modelKey: state.modelKey,
    hasModel: state.hasModel,
    meshCount: state.meshCount,
    wireframe: state.wireframe,
    showGrid: state.showGrid,
    grid: state.showGrid,
    autoSpin: state.autoSpin,
    spin: state.autoSpin,
    deployDemo: state.deployDemo,
    deploy: state.deployDemo,
    deployEnabled: state.deployEnabled,
    deployProgress: state.deployProgress,
    theta: orbit.theta,
    phi: orbit.phi,
    radius: orbit.radius,
    targetY: orbit.targetY,
    hasRenderer: Boolean(renderer),
    renderer: Boolean(renderer),
    disposed: state.disposed,
  });

  const dispose = () => {
    if (state.disposed) return false;
    state.disposed = true;
    if (rafId && typeof globalThis.cancelAnimationFrame === 'function') {
      globalThis.cancelAnimationFrame(rafId);
    }
    rafId = 0;
    for (const item of attached) {
      try { item.target.removeEventListener(item.type, item.handler, item.opts); } catch { /* ignore */ }
    }
    attached.length = 0;
    pointers.clear();
    clearModel();
    state.hasModel = false;
    state.meshCount = 0;
    for (const geometry of sharedGeometries) geometry?.dispose?.();
    for (const material of sharedMaterials) material?.dispose?.();
    sharedGeometries.clear();
    sharedMaterials.clear();
    if (renderer && typeof renderer.dispose === 'function') {
      try { renderer.dispose(); } catch { /* ignore */ }
    }
    renderer = null;
    return true;
  };

  /* ── optional rAF loop ─────────────────────────────────────────────────── */

  let rafId = 0;
  let lastFrameTime = null;
  if (autoStart && typeof globalThis.requestAnimationFrame === 'function') {
    const frame = (now) => {
      if (state.disposed) return;
      const time = isNum(now) ? now : 0;
      const dt = lastFrameTime === null ? 0.016 : clamp((time - lastFrameTime) / 1000, 0, 0.1);
      lastFrameTime = time;
      update(dt);
      render();
      rafId = globalThis.requestAnimationFrame(frame);
    };
    rafId = globalThis.requestAnimationFrame(frame);
  }

  return {
    setComponent,
    fitView(home = false) {
      if (!modelRoot || !THREE.Box3) return false;
      const box = new THREE.Box3().setFromObject(modelRoot);
      if (box.isEmpty()) return false;
      // Horizontal reach is measured from the spin axis so a turning model never clips.
      const reach = Math.hypot(Math.max(-box.min.x, box.max.x), Math.max(-box.min.z, box.max.z));
      const half = (box.max.y - box.min.y) / 2;
      const tan = Math.tan((camera.fov * Math.PI) / 360);
      const radius = Math.max((half + reach * 0.35) / tan, reach / (tan * camera.aspect)) * 1.04 + reach * 0.3;
      Object.assign(orbit, { radius, targetX: 0, targetY: box.min.y + half, targetZ: 0 });
      if (home) Object.assign(orbit, { theta: orbitHome.theta, phi: orbitHome.phi });
      zoomMin = radius * 0.3;
      zoomMax = radius * 3;
      applyOrbit();
      render();
      return true;
    },
    setWireframe,
    setShowGrid,
    setAutoSpin,
    setDeployDemo,
    resetView,
    resize,
    update,
    render,
    getState,
    orbitBy,
    zoomBy,
    dispose,
  };
}
