/**
 * Shared ZADS ground-asset builders (launch pads, Mechazilla mount, landing zones, ASDS droneships).
 *
 * Pure, dependency-injected module: ZERO imports. Both `scenery.js` (data-driven Earth scenery) and
 * `pad-stage.js` (Ground Control 3D stage) (and `showcase-stage.js` for LC-39A heavy geometry)
 * delegate here so every ground asset is built from a single geometry SSOT.
 *
 * Context (`ctx`):
 *   {
 *     THREE,                 injected Three.js namespace (required)
 *     material,              (color, extra) => material instance (required)
 *     trackGeo,              (geometry) => geometry (disposal tracking; optional)
 *     addFloodlight,         (parent, options) => fixture (optional)
 *     concreteTex,           optional concrete texture for apron/pad materials
 *     mountTopY,             0 in scenery, 4.5 in Ground Control (launch pedestal top)
 *     includeStudioOcean,    true only for the Ground Control studio droneship
 *     includeRadarRing,      dynamic-stationing radar ring (dynamic ASDS only)
 *   }
 */

const TWO_PI = Math.PI * 2;
const CYAN = 0x35d6ff;
const APRON_COLOR = 0x6e737a;
const CONCRETE_COLOR = 0x7d8288;

const isNum = (value) => typeof value === 'number' && Number.isFinite(value);
const clamp = (value, lo, hi) => (value < lo ? lo : value > hi ? hi : value);
const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

function wedgeGeometry(THREE, width, height, depth) {
  const geometry = new THREE.BufferGeometry();
  const positions = new Float32Array([
    // front triangle (z = -depth/2)
    0, 0, -depth / 2, width, 0, -depth / 2, 0, height, -depth / 2,
    // back triangle (z = +depth/2) reversed winding
    0, 0, depth / 2, 0, height, depth / 2, width, 0, depth / 2,
    // bottom quad
    0, 0, -depth / 2, 0, 0, depth / 2, width, 0, depth / 2,
    0, 0, -depth / 2, width, 0, depth / 2, width, 0, -depth / 2,
    // vertical back quad (x = 0)
    0, 0, -depth / 2, 0, height, -depth / 2, 0, height, depth / 2,
    0, 0, -depth / 2, 0, height, depth / 2, 0, 0, depth / 2,
    // sloped face
    0, height, -depth / 2, 0, height, depth / 2, width, 0, depth / 2,
    0, height, -depth / 2, width, 0, depth / 2, width, 0, -depth / 2,
  ]);
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  if (typeof geometry.computeVertexNormals === 'function') geometry.computeVertexNormals();
  return geometry;
}

function createKit(site, ctx) {
  if (!isObject(ctx)) throw new TypeError('ground-assets: context is required');
  const THREE = ctx.THREE;
  if (!THREE || typeof ctx.material !== 'function') {
    throw new TypeError('ground-assets: context requires THREE and material(color, extra)');
  }
  const material = ctx.material;
  const trackGeo = typeof ctx.trackGeo === 'function' ? ctx.trackGeo : (geometry) => geometry;
  const addFloodlight = typeof ctx.addFloodlight === 'function' ? ctx.addFloodlight : () => null;
  const concreteTex = ctx.concreteTex ?? null;
  const mountTopY = isNum(ctx.mountTopY) ? ctx.mountTopY : 0;
  const includeStudioOcean = Boolean(ctx.includeStudioOcean);
  const includeRadarRing = Boolean(ctx.includeRadarRing);
  const doubleSide = THREE.DoubleSide;
  const sideExtra = doubleSide !== undefined ? { side: doubleSide } : {};

  const addMesh = (parent, geometry, mat, x = 0, y = 0, z = 0, name = '') => {
    const tracked = trackGeo(geometry) ?? geometry;
    const mesh = new THREE.Mesh(tracked, mat);
    mesh.position.set(x, y, z);
    const transparent = Boolean(
      mat && (mat.transparent || mat.depthWrite === false
        || (THREE.AdditiveBlending !== undefined && mat.blending === THREE.AdditiveBlending)),
    );
    if ('castShadow' in mesh) mesh.castShadow = !transparent;
    if ('receiveShadow' in mesh) mesh.receiveShadow = !transparent;
    if (name) mesh.name = name;
    parent.add(mesh);
    return mesh;
  };

  const box = (parent, w, h, d, mat, x = 0, y = 0, z = 0, name = '') => (
    addMesh(parent, new THREE.BoxGeometry(w, h, d), mat, x, y, z, name)
  );
  const cyl = (parent, rt, rb, h, seg, mat, x = 0, y = 0, z = 0, name = '', opts = {}) => (
    addMesh(
      parent,
      new THREE.CylinderGeometry(rt, rb, h, seg, 1, Boolean(opts.openEnded)),
      mat, x, y, z, name,
    )
  );
  const sphere = (parent, radius, mat, x = 0, y = 0, z = 0, name = '') => (
    addMesh(parent, new THREE.SphereGeometry(radius, 18, 12), mat, x, y, z, name)
  );
  const strut = (parent, x1, y1, z1, x2, y2, z2, thickness, mat, name = '') => {
    const dx = x2 - x1;
    const dy = y2 - y1;
    const dz = z2 - z1;
    const len = Math.hypot(dx, dy, dz);
    if (len < 1e-4) return null;
    const node = box(parent, thickness, len, thickness, mat, (x1 + x2) / 2, (y1 + y2) / 2, (z1 + z2) / 2, name);
    if (node.quaternion?.setFromUnitVectors && THREE.Vector3) {
      node.quaternion.setFromUnitVectors(
        new THREE.Vector3(0, 1, 0),
        new THREE.Vector3(dx / len, dy / len, dz / len),
      );
    } else if (node.rotation) {
      node.rotation.z = -Math.atan2(dx, dy);
      node.rotation.x = Math.atan2(dz, Math.hypot(dx, dy));
    }
    return node;
  };
  const latheRing = (parent, rInner, rOuter, thickness, mat, x = 0, y = 0, z = 0, name = '') => {
    const points = [
      new THREE.Vector2(rInner, 0),
      new THREE.Vector2(rOuter, 0),
      new THREE.Vector2(rOuter, thickness),
      new THREE.Vector2(rInner, thickness),
      new THREE.Vector2(rInner, 0),
    ];
    return addMesh(parent, new THREE.LatheGeometry(points, 64), mat, x, y, z, name);
  };

  const s = (color, roughness = 0.78, metalness = 0.12, extra = {}) => (
    material(color, { roughness, metalness, ...extra })
  );
  const b = (color, extra = {}) => (
    material(color, {
      roughness: 0.35, metalness: 0.05, emissive: color, emissiveIntensity: 1.4, ...extra,
    })
  );
  const textured = (color, extra) => {
    if (concreteTex) return material(color, { ...extra, map: concreteTex });
    return material(color, extra);
  };

  const palette = {
    apron: s(APRON_COLOR, 0.9, 0.08),
    apronTex: textured(APRON_COLOR, { roughness: 0.92, metalness: 0.04 }),
    apronRim: s(0x4e545c, 0.92, 0.08),
    concrete: s(CONCRETE_COLOR, 0.92, 0.04),
    concreteTex: textured(CONCRETE_COLOR, { roughness: 0.92, metalness: 0.04 }),
    concreteDark: s(0x4c5056, 0.94, 0.05),
    concreteWedge: s(0x747980, 0.93, 0.04, sideExtra),
    trench: s(0x191d22, 0.95, 0.05),
    steel: s(0xc9d2dc, 0.44, 0.62),
    steelRaw: s(0x8d99a6, 0.5, 0.58),
    steelWarm: s(0xbfc9d4, 0.48, 0.55),
    steelDark: s(0x4a525c, 0.55, 0.5),
    white: s(0xeef3f7, 0.5, 0.15),
    whitePaint: s(0xe9eef3, 0.82, 0.05),
    darkPaint: s(0x222830, 0.9, 0.05),
    hazard: s(0xf5a623, 0.62, 0.15),
    hazardDark: s(0x14171c, 0.68, 0.15),
    deck: s(0x2a3037, 0.74, 0.34),
    hull: s(0x1b232c, 0.62, 0.42),
    hullDeep: s(0x10161c, 0.7, 0.35),
    antifouling: s(0x6b2622, 0.82, 0.2),
    wingWhite: s(0xd9dfe4, 0.6, 0.22),
    container: s(0xd7dde2, 0.68, 0.22),
    ocean: s(0x0a2a46, 0.28, 0.22, { transparent: true, opacity: 0.95 }),
    oceanDeep: s(0x06182b, 0.36, 0.16),
    light: b(0xdff4ff),
    beacon: b(0xff4a3d),
    amberLight: b(0xffc857),
    cyan: b(CYAN, { transparent: true, opacity: 0.75, ...sideExtra }),
    ripple: b(CYAN, { transparent: true, opacity: 0.16, ...sideExtra }),
    radar: b(CYAN, { transparent: true, opacity: 0.5, ...sideExtra }),
    radarOuter: b(CYAN, { transparent: true, opacity: 0.24, ...sideExtra }),
    radarTick: b(0xa9ecff, { transparent: true, opacity: 0.72, ...sideExtra }),
  };

  const floodlight = (parent, options) => addFloodlight(parent, {
    angle: 0.8,
    color: 0xfff1d6,
    intensity: 520,
    distance: 150,
    castShadow: false,
    bulbRadius: 0.52,
    ...options,
  });

  return {
    THREE, site: site ?? {}, palette, material, addMesh, box, cyl, sphere, strut, latheRing,
    floodlight, mountTopY, concreteTex, includeStudioOcean, includeRadarRing,
    wedge: (w, h, d) => wedgeGeometry(THREE, w, h, d),
  };
}

/* ── Falcon 9 strongback launch pad ──────────────────────────────────────── */

export function buildStrongbackPadAsset(site, ctx) {
  const kit = createKit(site, ctx);
  const {
    palette, box, cyl, sphere, strut, latheRing, floodlight, mountTopY,
  } = kit;
  const group = new kit.THREE.Group();
  group.name = 'ground-strongback-pad';

  // Textured concrete apron flush with y = 0.
  const apronRim = cyl(group, 42.4, 42.4, 0.34, 56, palette.apronRim, 0, -0.26, 0, 'apron-rim');
  const apron = cyl(group, 42, 42, 0.5, 56, palette.apronTex, 0, -0.25, 0, 'launch-apron');

  // Flame trench + concrete retaining walls.
  const flameTrench = box(group, 8.5, 0.5, 24, palette.trench, 0, -0.22, 16, 'flame-trench');
  box(group, 1.2, 1.4, 22, palette.concreteDark, -4.8, 0.5, 15, 'flame-trench-wall');
  box(group, 1.2, 1.4, 22, palette.concreteDark, 4.8, 0.5, 15, 'flame-trench-wall');

  // Launch pedestal with top flush at mountTopY (0 scenery, 4.5 Ground Control).
  const pedestal = box(group, 15, 5, 15, palette.concrete, 0, mountTopY - 2.5, 0, 'launch-pedestal');
  box(group, 8.5, 0.5, 8.5, palette.steelDark, 0, mountTopY + 0.25, 0, 'mount-ring');
  box(group, 16.4, 0.5, 16.4, palette.concreteDark, 0, mountTopY - 4.75, 0, 'pedestal-plinth');

  // Four heavy hold-down clamp arms around pad centre at r = 2.1 m.
  const clamps = [];
  for (let k = 0; k < 4; k += 1) {
    const angle = Math.PI / 4 + (Math.PI / 2) * k;
    const clamp = box(
      group, 0.55, 0.75, 1.2, palette.steelDark,
      Math.cos(angle) * 2.1, mountTopY + 0.375, Math.sin(angle) * 2.1, 'hold-down-clamp',
    );
    clamp.rotation.y = -angle;
    clamps.push(clamp);
  }

  // Open white/light-grey steel lattice Transporter-Erector strongback tower behind the pad.
  const strongback = new kit.THREE.Group();
  strongback.name = 'strongback';
  strongback.position.set(0, 0, 7.2);
  const sbW = 3.8;
  const sbD = 3.2;
  const sbH = 66;
  const bays = 12;
  const bayH = sbH / bays;
  const hw = sbW / 2;
  const hd = sbD / 2;
  for (const sx of [-hw, hw]) {
    for (const sz of [-hd, hd]) {
      box(strongback, 0.36, sbH, 0.36, palette.steel, sx, sbH / 2, sz, 'strongback-rail');
    }
  }
  for (let b = 0; b <= bays; b += 1) {
    const y = b * bayH;
    box(strongback, sbW, 0.24, 0.24, palette.steel, 0, y, -hd, 'strongback-rung');
    box(strongback, sbW, 0.24, 0.24, palette.steel, 0, y, hd, 'strongback-rung');
    box(strongback, 0.24, 0.24, sbD, palette.steel, -hw, y, 0, 'strongback-rung');
    box(strongback, 0.24, 0.24, sbD, palette.steel, hw, y, 0, 'strongback-rung');
    if (b < bays) {
      const yNext = (b + 1) * bayH;
      const flip = b % 2 === 0;
      strut(strongback, flip ? -hw : hw, y, -hd, flip ? hw : -hw, yNext, -hd, 0.16, palette.steelWarm, 'strongback-brace');
      strut(strongback, flip ? hw : -hw, y, hd, flip ? -hw : hw, yNext, hd, 0.16, palette.steelWarm, 'strongback-brace');
      strut(strongback, -hw, y, flip ? -hd : hd, -hw, yNext, flip ? hd : -hd, 0.16, palette.steelWarm, 'strongback-brace');
      strut(strongback, hw, y, flip ? hd : -hd, hw, yNext, flip ? -hd : hd, 0.16, palette.steelWarm, 'strongback-brace');
    }
  }
  // Upper Falcon 9 umbilical cradle arms reaching toward the rocket (-Z local / world).
  box(strongback, 4.4, 2.2, 2.6, palette.steel, 0, 56, -2.2, 'umbilical-cradle');
  box(strongback, 0.6, 1.4, 4.4, palette.steel, -2.0, 56, -4.4, 'umbilical-arm');
  box(strongback, 0.6, 1.4, 4.4, palette.steel, 2.0, 56, -4.4, 'umbilical-arm');
  box(strongback, 0.8, 1.2, 3.6, palette.steelDark, 0, 44, -3.4, 'umbilical-swing-arm');
  // Base hydraulic tilt hinge blocks + service pipe riser.
  box(strongback, 5.4, 3.2, 5.0, palette.concrete, 0, 1.6, 0.4, 'strongback-base');
  cyl(strongback, 0.35, 0.35, 62, 10, palette.white, 1.2, 31, 0, 'service-pipe');
  group.add(strongback);

  // Four corner lightning protection masts with beacons.
  const masts = [];
  for (const sx of [-1, 1]) {
    for (const sz of [-1, 1]) {
      const mx = sx * 32;
      const mz = sz * 32;
      box(group, 2.6, 2.2, 2.6, palette.concreteDark, mx, 1.1, mz, 'mast-plinth');
      const mast = cyl(group, 0.28, 0.78, 78, 10, palette.steelWarm, mx, 40, mz, 'lightning-mast');
      box(group, 2.4, 0.22, 0.22, palette.steelWarm, mx, 68, mz, 'mast-crossarm');
      const beacon = sphere(group, 0.45, palette.beacon, mx, 79.4, mz, 'mast-beacon');
      masts.push({ x: mx, z: mz, mast, beacon });
    }
  }

  // Twin white LOX/RP-1 Hortonspheres + horizontal cryo bullets on support legs.
  const tankFarm = new kit.THREE.Group();
  tankFarm.name = 'tank-farm';
  tankFarm.position.set(-36, 0, 0);
  for (const zOff of [-7, 7]) {
    box(tankFarm, 7.6, 0.35, 7.6, palette.concreteDark, 0, 0.18, zOff, 'tank-plinth');
    sphere(tankFarm, 3.8, palette.white, 0, 7.0, zOff, 'hortonsphere');
    for (const sx of [-1, 1]) {
      for (const sz of [-1, 1]) {
        cyl(tankFarm, 0.28, 0.34, 7.0, 8, palette.steelDark, sx * 2.3, 3.5, zOff + sz * 2.3, 'tank-leg');
      }
    }
    const bullet = cyl(tankFarm, 2.2, 2.2, 11, 16, palette.white, 9.6, 3.0, zOff, 'cryo-bullet');
    bullet.rotation.z = Math.PI / 2;
    box(tankFarm, 1.2, 2.4, 4.2, palette.concreteDark, 5.0, 1.2, zOff, 'cryo-saddle');
    box(tankFarm, 1.2, 2.4, 4.2, palette.concreteDark, 14.2, 1.2, zOff, 'cryo-saddle');
  }
  group.add(tankFarm);

  // Real cast-shadow corner floodlights aimed at the pedestal / strongback.
  const floodlights = [];
  for (let k = 0; k < masts.length; k += 1) {
    const { x, z } = masts[k];
    floodlights.push(floodlight(group, {
      x: x * 0.98, y: 32.5, z: z * 0.98,
      aimX: 0, aimY: mountTopY + 12, aimZ: 0,
      color: 0xfff1d6, intensity: 560, distance: 165, angle: 0.8,
      castShadow: k < 2, bulbRadius: 0.56,
    }));
  }
  for (const sx of [-1, 1]) {
    floodlights.push(floodlight(group, {
      x: sx * 1.6, y: 30, z: 7.2 + 1.8,
      aimX: 0, aimY: 20, aimZ: 7.2,
      color: 0xe6f2ff, intensity: 220, distance: 90, angle: 0.85,
      castShadow: false, bulbRadius: 0.34,
    }));
  }

  const parts = {
    apron, apronRim, pedestal, clamps, strongback, masts, tankFarm, floodlights,
    flameTrench, mechazilla: null, chopstickArms: null, qdArm: null, fssTower: null,
  };
  group.userData = { assetType: 'strongback', parts };
  return { group, assetType: 'strongback', animation: null };
}

/* ── LC-39A Falcon Heavy pad (heavy-strongback canonical local frame) ───── */

export const HEAVY_CORE_OFFSETS = Object.freeze([-4.27, 0, 4.27]);

export function buildHeavyStrongbackPadAsset(site, ctx) {
  const kit = createKit(site, ctx);
  const {
    palette, box, cyl, sphere, strut, latheRing, floodlight, mountTopY,
  } = kit;
  const group = new kit.THREE.Group();
  group.name = 'ground-heavy-strongback-pad';

  // Concrete apron r = 48 m.
  const apronRim = cyl(group, 48.4, 48.4, 0.34, 64, palette.apronRim, 0, -0.26, 0, 'apron-rim');
  const apron = cyl(group, 48, 48, 0.5, 64, palette.apronTex, 0, -0.25, 0, 'launch-apron');

  // Wide heavy pedestal 20 m (X) x 15 m (Z), top flush at mountTopY.
  box(group, 21.5, 0.5, 16.5, palette.concreteDark, 0, mountTopY - 4.75, 0, 'pedestal-plinth');
  const pedestal = box(group, 20, 5, 15, palette.concrete, 0, mountTopY - 2.5, 0, 'heavy-pedestal');

  // Three booster mount rings + 12 hold-down clamps (4 around each core centre).
  const mountRings = [];
  const clamps = [];
  for (const coreX of HEAVY_CORE_OFFSETS) {
    mountRings.push(latheRing(
      group, 1.86, 2.36, 0.3, palette.steelDark, coreX, mountTopY + 0.02, 0, 'heavy-mount-ring',
    ));
    for (let k = 0; k < 4; k += 1) {
      const angle = Math.PI / 4 + (Math.PI / 2) * k;
      const clamp = box(
        group, 0.55, 0.75, 1.2, palette.steelDark,
        coreX + Math.cos(angle) * 2.1, mountTopY + 0.375, Math.sin(angle) * 2.1, 'hold-down-clamp',
      );
      clamp.rotation.y = -angle;
      clamps.push(clamp);
    }
  }

  // Flame trench along +Z, perpendicular to the core line (X).
  const flameTrench = box(group, 24, 0.5, 26, palette.trench, 0, -0.22, 22, 'flame-trench');
  box(group, 1.3, 1.5, 26, palette.concreteDark, -12.65, 0.75, 22, 'flame-trench-wall');
  box(group, 1.3, 1.5, 26, palette.concreteDark, 12.65, 0.75, 22, 'flame-trench-wall');
  box(group, 8.0, 0.14, 26, palette.trench, 0, 0.06, 22, 'flame-trench-channel');

  // Heavy Transporter/Erector strongback PARALLEL & FACE-TO-FACE behind all 3 cores:
  // centred at x = 0, z = -7.6 m; 4.4 m wide (X) x 3.4 m deep (Z) x 68 m tall.
  const strongback = new kit.THREE.Group();
  strongback.name = 'strongback';
  strongback.position.set(0, 0, -7.6);
  const sbW = 4.4;
  const sbD = 3.4;
  const sbH = 68;
  const hw = sbW / 2;
  const hd = sbD / 2;
  const bays = 12;
  const bayH = sbH / bays;
  for (const sx of [-hw, hw]) {
    for (const sz of [-hd, hd]) {
      box(strongback, 0.46, sbH, 0.46, palette.steelWarm, sx, sbH / 2, sz, 'strongback-rail');
    }
  }
  for (let b = 0; b <= bays; b += 1) {
    const y = b * bayH;
    box(strongback, sbW, 0.3, 0.3, palette.steel, 0, y, -hd, 'strongback-rung');
    box(strongback, sbW, 0.3, 0.3, palette.steel, 0, y, hd, 'strongback-rung');
    box(strongback, 0.3, 0.3, sbD, palette.steel, -hw, y, 0, 'strongback-rung');
    box(strongback, 0.3, 0.3, sbD, palette.steel, hw, y, 0, 'strongback-rung');
    if (b < bays) {
      const yNext = (b + 1) * bayH;
      const flip = b % 2 === 0;
      strut(strongback, flip ? -hw : hw, y, -hd, flip ? hw : -hw, yNext, -hd, 0.2, palette.steel, 'strongback-brace');
      strut(strongback, flip ? hw : -hw, y, hd, flip ? -hw : hw, yNext, hd, 0.2, palette.steel, 'strongback-brace');
      strut(strongback, -hw, y, flip ? -hd : hd, -hw, yNext, flip ? hd : -hd, 0.2, palette.steel, 'strongback-brace');
      strut(strongback, hw, y, flip ? hd : -hd, hw, yNext, flip ? -hd : hd, 0.2, palette.steel, 'strongback-brace');
    }
  }
  // Upper umbilical cradle flanking S2 outside r = 1.83 m; center plate kisses -1.90 m (7 cm clearance).
  box(strongback, 4.6, 2.2, 0.9, palette.steelRaw, 0, 58, 4.6, 'umbilical-cradle-head');
  box(strongback, 0.55, 1.6, 4.5, palette.steel, -2.10, 58, 3.95, 'umbilical-cradle-arm');
  box(strongback, 0.55, 1.6, 4.5, palette.steel, 2.10, 58, 3.95, 'umbilical-cradle-arm');
  box(strongback, 1.6, 1.2, 0.7, palette.steelDark, 0, 58, 5.35, 'umbilical-plate');
  box(strongback, 0.9, 1.2, 3.9, palette.steelDark, 0, 44, 3.70, 'umbilical-swing-arm');
  // Base hydraulic tilt hinge blocks + service pipe risers.
  box(strongback, 6.4, 3.4, 5.6, palette.concrete, 0, 1.7, 0.4, 'strongback-base');
  box(strongback, 2.2, 2.2, 2.6, palette.steelDark, -1.9, 2.4, 0.4, 'strongback-hinge');
  box(strongback, 2.2, 2.2, 2.6, palette.steelDark, 1.9, 2.4, 0.4, 'strongback-hinge');
  cyl(strongback, 0.4, 0.4, 64, 10, palette.white, 1.55, 32, 0.9, 'service-pipe');
  cyl(strongback, 0.32, 0.32, 60, 10, palette.steelRaw, -1.55, 30, 0.9, 'service-pipe');
  group.add(strongback);

  // Distinct LC-39A Fixed Service Structure (FSS) tower at x = +19.5, z = -10.5.
  const fss = new kit.THREE.Group();
  fss.name = 'fss-tower';
  fss.position.set(19.5, 0, -10.5);
  const fssHalf = 3.2;
  const fssTop = 82;
  const fssLevels = 13;
  const fssBay = fssTop / fssLevels;
  for (const sx of [-1, 1]) {
    for (const sz of [-1, 1]) {
      box(fss, 0.74, fssTop, 0.74, palette.steelDark, sx * fssHalf, fssTop / 2, sz * fssHalf, 'fss-column');
    }
  }
  for (let level = 0; level <= fssLevels; level += 1) {
    const y = level * fssBay;
    for (const sz of [-1, 1]) {
      box(fss, fssHalf * 2, 0.36, 0.36, palette.steelDark, 0, y, sz * fssHalf, 'fss-frame');
    }
    for (const sx of [-1, 1]) {
      box(fss, 0.36, 0.36, fssHalf * 2, palette.steelDark, sx * fssHalf, y, 0, 'fss-frame');
    }
    if (level < fssLevels) {
      const y1 = (level + 1) * fssBay;
      const flip = level % 2 === 0;
      for (const sz of [-1, 1]) {
        strut(fss, flip ? -fssHalf : fssHalf, y, sz * fssHalf, flip ? fssHalf : -fssHalf, y1, sz * fssHalf, 0.24, palette.steelRaw, 'fss-brace');
      }
      for (const sx of [-1, 1]) {
        strut(fss, sx * fssHalf, y, flip ? -fssHalf : fssHalf, sx * fssHalf, y1, flip ? fssHalf : -fssHalf, 0.24, palette.steelRaw, 'fss-brace');
      }
    }
  }
  // Elevator core + landings.
  box(fss, 2.8, 78, 2.8, palette.steelRaw, -0.4, 39, 0.4, 'fss-elevator-core');
  for (const y of [14, 28, 42, 56, 70]) {
    box(fss, 3.2, 0.34, 3.2, palette.steelDark, -0.4, y, 0.4, 'fss-elevator-landing');
  }
  // Roof deck + lightning mast to ~104 m + red beacon.
  box(fss, 8.4, 1.2, 8.4, palette.steelDark, 0, fssTop + 0.6, 0, 'fss-roof-deck');
  cyl(fss, 0.26, 0.44, 22, 10, palette.steelWarm, 2.4, fssTop + 11, 2.4, 'fss-lightning-mast');
  sphere(fss, 0.55, palette.beacon, 2.4, 104.4, 2.4, 'fss-beacon');
  // Parked white/grey Crew Access Arm at y = 56 m with angled white-room bridge.
  const accessArm = new kit.THREE.Group();
  accessArm.name = 'crew-access-arm';
  accessArm.position.set(0, 56, 0);
  accessArm.rotation.y = -0.30;
  box(accessArm, 10.5, 1.8, 2.4, palette.whitePaint, -8.2, 0, 0, 'crew-access-arm-beam');
  box(accessArm, 10.0, 0.4, 2.8, palette.steelWarm, -8.2, 1.05, 0, 'crew-access-arm-roof');
  box(accessArm, 2.4, 2.0, 2.8, palette.steelDark, -3.4, 0, 0, 'crew-access-arm-hinge');
  for (const sz of [-1.1, 1.1]) {
    strut(accessArm, -3.4, 0.6, sz, -13.2, 0.6, sz, 0.22, palette.steelWarm, 'crew-access-arm-truss');
  }
  const whiteRoom = new kit.THREE.Group();
  whiteRoom.name = 'white-room-bridge';
  whiteRoom.position.set(-13.8, 0, 0);
  whiteRoom.rotation.y = 0.42;
  box(whiteRoom, 3.8, 3.0, 4.0, palette.white, 0, 0.2, 0, 'white-room-body');
  box(whiteRoom, 3.4, 0.34, 3.6, palette.steelWarm, 0, 1.86, 0, 'white-room-roof');
  box(whiteRoom, 1.4, 2.2, 0.16, palette.steelDark, 0, -0.2, 2.04, 'white-room-door');
  box(whiteRoom, 1.2, 0.5, 0.14, palette.light, 1.0, 0.7, 2.02, 'white-room-window');
  accessArm.add(whiteRoom);
  fss.add(accessArm);
  group.add(fss);

  // Four perimeter lightning masts with beacons.
  const masts = [];
  const mastSpots = [[-32, -32], [32, -32], [-32, 32], [32, 32]];
  for (let k = 0; k < mastSpots.length; k += 1) {
    const [mx, mz] = mastSpots[k];
    box(group, 2.8, 2.2, 2.8, palette.concreteDark, mx, 1.1, mz, 'mast-plinth');
    const mast = cyl(group, 0.3, 0.8, 78, 10, palette.steelWarm, mx, 40, mz, 'lightning-mast');
    box(group, 2.6, 0.22, 0.22, palette.steelWarm, mx, 68, mz, 'mast-crossarm');
    const beacon = sphere(group, 0.48, palette.beacon, mx, 79.4, mz, 'mast-beacon');
    masts.push({ x: mx, z: mz, mast, beacon });
  }

  // 3-sphere cryo tank farm on support legs.
  const tankFarm = new kit.THREE.Group();
  tankFarm.name = 'tank-farm';
  tankFarm.position.set(-36, 0, 0);
  for (const zOff of [-10, 0, 10]) {
    box(tankFarm, 8.0, 0.35, 8.0, palette.concreteDark, 0, 0.18, zOff, 'tank-plinth');
    sphere(tankFarm, 4.0, palette.white, 0, 7.2, zOff, 'hortonsphere');
    for (const sx of [-1, 1]) {
      for (const sz of [-1, 1]) {
        cyl(tankFarm, 0.3, 0.36, 7.2, 8, palette.steelDark, sx * 2.4, 3.6, zOff + sz * 2.4, 'tank-leg');
      }
    }
  }
  group.add(tankFarm);

  // Corner floodlights aimed at the heavy pedestal.
  const floodlights = [];
  const lightSpots = [[-32, -28], [32, -28], [-32, 30], [32, 30]];
  for (let k = 0; k < lightSpots.length; k += 1) {
    const [x, z] = lightSpots[k];
    floodlights.push(floodlight(group, {
      x, y: 30, z,
      aimX: 0, aimY: mountTopY + 12, aimZ: 0,
      color: 0xfff1d6, intensity: 560, distance: 170, angle: 0.8,
      castShadow: k < 2, bulbRadius: 0.56,
    }));
  }

  const parts = {
    apron, apronRim, pedestal, clamps, strongback, fssTower: fss, masts, tankFarm,
    floodlights, mountRings, flameTrench, mechazilla: null, chopstickArms: null, qdArm: null,
  };
  group.userData = { assetType: 'heavy-strongback', parts };
  return { group, assetType: 'heavy-strongback', animation: null };
}

/* ── Mechazilla launch mount (Pad 2 / Starbase catch tower) ───────────────── */

export function buildMechazillaPadAsset(site, ctx) {
  const kit = createKit(site, ctx);
  const {
    palette, addMesh, box, cyl, sphere, strut, latheRing, floodlight,
  } = kit;
  const group = new kit.THREE.Group();
  group.name = 'ground-mechazilla-pad';
  const contactAltM = isNum(site?.contactAltM) ? site.contactAltM : 82.0;

  // Concrete apron.
  const apronRim = cyl(group, 42.4, 42.4, 0.34, 56, palette.apronRim, 0, -0.26, 0, 'apron-rim');
  const apron = cyl(group, 42, 42, 0.5, 56, palette.apronTex, 0, -0.25, 0, 'launch-apron');

  // Concrete-arch Orbital Launch Mount (OLM) with sloped blast buttress + hollow table ring.
  const olm = new kit.THREE.Group();
  olm.name = 'orbital-launch-mount';
  for (const side of [-1, 1]) {
    box(olm, 4.6, 17.5, 15, palette.concrete, side * 8.8, 8.75, 0, 'olm-arch-pier');
    box(olm, 6.2, 5.0, 16, palette.concreteDark, side * 8.8, 2.5, 0, 'olm-arch-pier-footing');
  }
  addMesh(olm, kit.wedge(7.2, 14.2, 15), palette.concreteWedge, 11.0, 0, 0, 'olm-blast-buttress');
  box(olm, 6.4, 4.7, 15, palette.concrete, -7.8, 17.15, 0, 'olm-bridge-deck');
  box(olm, 6.4, 4.7, 15, palette.concrete, 7.8, 17.15, 0, 'olm-bridge-deck');
  box(olm, 9.2, 4.7, 2.9, palette.concrete, 0, 17.15, -6.05, 'olm-bridge-deck');
  box(olm, 9.2, 4.7, 2.9, palette.concrete, 0, 17.15, 6.05, 'olm-bridge-deck');
  box(olm, 9.2, 3.8, 9.2, palette.trench, 0, 16.8, 0, 'olm-flame-trench-interior');
  // Hollow circular launch table ring (open centre) + blast shield lip.
  const tableRing = latheRing(olm, 4.55, 5.4, 1.6, palette.steelDark, 0, 18.2, 0, 'olm-table-ring');
  latheRing(olm, 4.55, 5.4, 0.34, palette.steelWarm, 0, 19.8, 0, 'olm-blast-shield');
  cyl(olm, 4.55, 4.55, 1.6, 48, palette.steelDark, 0, 19.0, 0, 'olm-table-inner-collar', { openEnded: true });
  group.add(olm);

  // 16-bay lattice Mechazilla catch tower with base bunker, guide rails, stair core and penthouse.
  const towerX = -22.5;
  const towerZ = 0;
  const towerHalf = 4.3;
  const tower = new kit.THREE.Group();
  tower.name = 'mechazilla-tower';
  box(tower, 14, 11, 14, palette.concrete, towerX, 5.5, towerZ, 'tower-bunker-lower');
  box(tower, 11, 4.5, 11, palette.concreteDark, towerX, 13.25, towerZ, 'tower-bunker-plinth');
  for (const bayZ of [-2.8, 2.8]) {
    box(tower, 0.28, 5.4, 2.4, palette.trench, towerX + 7.02, 4.3, towerZ + bayZ, 'tower-bunker-bay');
  }
  box(tower, 0.28, 2.7, 2.0, palette.trench, towerX + 5.52, 13.0, towerZ, 'tower-bunker-door');
  box(tower, 2.6, 5.0, 0.28, palette.trench, towerX, 4.4, towerZ + 7.02, 'tower-bunker-bay');

  const towerBaseY = 15.5;
  const towerTopY = 106;
  const columnHeight = towerTopY - towerBaseY;
  for (const sx of [-1, 1]) {
    for (const sz of [-1, 1]) {
      box(
        tower, 1.32, columnHeight, 1.32, palette.steelRaw,
        towerX + sx * towerHalf, towerBaseY + columnHeight / 2, towerZ + sz * towerHalf, 'tower-column',
      );
    }
  }
  for (const sz of [-1, 1]) {
    box(
      tower, 0.44, columnHeight - 10, 0.46, palette.steel,
      towerX + towerHalf + 0.78, towerBaseY + (columnHeight - 10) / 2, towerZ + sz * (towerHalf - 0.15), 'tower-guide-rail',
    );
  }
  box(tower, 2.4, columnHeight - 4, 3.6, palette.steelDark, towerX - towerHalf - 1.2, towerBaseY + (columnHeight - 4) / 2, towerZ, 'tower-stair-core');

  const towerLevels = 16;
  const levelHeight = (towerTopY - towerBaseY) / towerLevels;
  for (let level = 0; level <= towerLevels; level += 1) {
    const y = towerBaseY + level * levelHeight;
    for (const sz of [-1, 1]) {
      box(tower, towerHalf * 2, 0.46, 0.46, palette.steelWarm, towerX, y, towerZ + sz * towerHalf, 'tower-frame');
    }
    for (const sx of [-1, 1]) {
      box(tower, 0.46, 0.46, towerHalf * 2, palette.steelWarm, towerX + sx * towerHalf, y, towerZ, 'tower-frame');
    }
  }
  for (let bayIndex = 0; bayIndex < towerLevels; bayIndex += 1) {
    const y0 = towerBaseY + bayIndex * levelHeight;
    const y1 = y0 + levelHeight;
    for (const sz of [-1, 1]) {
      strut(tower, towerX - towerHalf, y0, towerZ + sz * towerHalf, towerX + towerHalf, y1, towerZ + sz * towerHalf, 0.28, palette.steelWarm, 'tower-brace');
      strut(tower, towerX + towerHalf, y0, towerZ + sz * towerHalf, towerX - towerHalf, y1, towerZ + sz * towerHalf, 0.28, palette.steelWarm, 'tower-brace');
    }
    for (const sx of [-1, 1]) {
      strut(tower, towerX + sx * towerHalf, y0, towerZ - towerHalf, towerX + sx * towerHalf, y1, towerZ + towerHalf, 0.28, palette.steelWarm, 'tower-brace');
      strut(tower, towerX + sx * towerHalf, y0, towerZ + towerHalf, towerX + sx * towerHalf, y1, towerZ - towerHalf, 0.28, palette.steelWarm, 'tower-brace');
    }
    if (bayIndex % 2 === 1) {
      const ym = (y0 + y1) / 2;
      for (const sx of [-1, 1]) {
        box(tower, 0.28, levelHeight, 0.28, palette.steelWarm, towerX + sx * towerHalf, ym, towerZ, 'tower-k-brace');
        strut(tower, towerX + sx * towerHalf, y0, towerZ - towerHalf, towerX + sx * towerHalf, ym, towerZ, 0.20, palette.steelWarm, 'tower-k-brace');
        strut(tower, towerX + sx * towerHalf, y0, towerZ + towerHalf, towerX + sx * towerHalf, ym, towerZ, 0.20, palette.steelWarm, 'tower-k-brace');
      }
    }
  }
  // Top crane penthouse, sheave overhang and lightning rod.
  box(tower, 11.2, 7.5, 11.2, palette.steelRaw, towerX, 109.75, towerZ, 'tower-penthouse');
  box(tower, 13, 1.1, 12, palette.steelDark, towerX + 1.1, 113.3, towerZ, 'tower-penthouse-overhang');
  box(tower, 2.2, 3.2, 9.2, palette.steelDark, towerX + towerHalf + 1.7, 108.4, towerZ, 'tower-sheave-box');
  box(tower, 0.28, 1.1, 4.8, palette.light, towerX + 5.62, 110.1, towerZ, 'tower-penthouse-window');
  const rodBaseY = 113.6;
  cyl(tower, 0.22, 0.32, 22, 8, palette.steelWarm, towerX + 3.8, rodBaseY + 11, towerZ + 3.8, 'tower-lightning-rod');
  sphere(tower, 0.55, palette.beacon, towerX + 3.8, rodBaseY + 22.3, towerZ + 3.8, 'tower-beacon');
  for (const y of [32, 56, 78, 100]) {
    box(tower, 0.8, 0.35, 0.5, palette.light, towerX + towerHalf + 0.62, y, towerZ, 'tower-light');
  }
  group.add(tower);

  // Open skeletal wrap-around carriage with twin tapered 4-chord box-truss chopstick arms.
  const carriage = new kit.THREE.Group();
  carriage.name = 'mechazilla-carriage';
  const carriageY = clamp(contactAltM, 20, 100);
  carriage.position.set(0, carriageY, 0);
  const cTop = 8.4;
  const cBot = -9.6;
  const cRearX = towerX - towerHalf - 1.15;
  const cFrontX = towerX + towerHalf + 1.25;
  const cHalfZ = towerHalf + 1.15;
  for (const cx of [cRearX, cFrontX]) {
    for (const cz of [-cHalfZ, cHalfZ]) {
      box(carriage, 0.92, cTop - cBot, 0.92, palette.steelRaw, cx, (cTop + cBot) / 2, cz, 'carriage-rail-column');
    }
  }
  for (const cy of [cBot, -3.8, 2.0, cTop]) {
    for (const cz of [-cHalfZ, cHalfZ]) {
      box(carriage, cFrontX - cRearX, 0.68, 0.68, palette.steelRaw, (cRearX + cFrontX) / 2, cy, cz, 'carriage-side-beam');
    }
    for (const cx of [cRearX, cFrontX]) {
      box(carriage, 0.68, 0.68, cHalfZ * 2, palette.steelDark, cx, cy, 0, 'carriage-cross-beam');
    }
  }
  for (const cz of [-cHalfZ, cHalfZ]) {
    strut(carriage, cRearX, cBot, cz, cFrontX, -3.8, cz, 0.34, palette.steelWarm, 'carriage-brace');
    strut(carriage, cFrontX, -3.8, cz, cRearX, 2.0, cz, 0.34, palette.steelWarm, 'carriage-brace');
    strut(carriage, cRearX, 2.0, cz, cFrontX, cTop, cz, 0.34, palette.steelWarm, 'carriage-brace');
  }
  const cableTopLocal = 109 - carriageY;
  for (const cz of [-3.4, 3.4]) {
    const cableLen = Math.max(2, cableTopLocal - cTop);
    cyl(carriage, 0.14, 0.14, cableLen, 8, palette.steel, cFrontX + 0.25, cTop + cableLen / 2, cz, 'chopstick-hoist-cable');
  }

  const chopstickArms = new kit.THREE.Group();
  chopstickArms.name = 'chopstick-arms';
  const hingeX = cFrontX + 0.35;
  const armEndX = 9.0;
  const armRootZ = 6.35;
  const armTipZ = 5.45;
  const armY = 0.85;
  const armBays = 9;
  const armRootHalfH = 2.25;
  const armTipHalfH = 0.7;
  const armHalfW = 0.86;
  for (const side of [-1, 1]) {
    const zRoot = side * armRootZ;
    const zTip = side * armTipZ;
    const zAt = (t) => zRoot + (zTip - zRoot) * t;
    const hAt = (t) => armRootHalfH + (armTipHalfH - armRootHalfH) * t;
    box(chopstickArms, 2.4, 5.2, 2.2, palette.steelRaw, hingeX - 0.55, armY, zRoot, 'chopstick-hinge-yoke');
    cyl(chopstickArms, 0.55, 0.55, 5.6, 16, palette.steelDark, hingeX - 0.15, armY, zRoot, 'chopstick-hinge-pin');
    for (const hSign of [-1, 1]) {
      for (const wSign of [-1, 1]) {
        strut(
          chopstickArms,
          hingeX, armY + hSign * armRootHalfH, zRoot + wSign * armHalfW,
          armEndX, armY + hSign * armTipHalfH, zTip + wSign * armHalfW,
          0.34, palette.steelRaw, 'chopstick-chord',
        );
      }
    }
    for (let bay = 0; bay <= armBays; bay += 1) {
      const t = bay / armBays;
      const x = hingeX + (armEndX - hingeX) * t;
      const zc = zAt(t);
      const halfH = hAt(t);
      for (const wSign of [-1, 1]) {
        strut(chopstickArms, x, armY - halfH, zc + wSign * armHalfW, x, armY + halfH, zc + wSign * armHalfW, 0.20, palette.steelRaw, 'chopstick-post');
      }
      for (const hSign of [-1, 1]) {
        strut(chopstickArms, x, armY + hSign * halfH, zc - armHalfW, x, armY + hSign * halfH, zc + armHalfW, 0.18, palette.steelDark, 'chopstick-transverse');
      }
    }
    for (let bay = 0; bay < armBays; bay += 1) {
      const t0 = bay / armBays;
      const t1 = (bay + 1) / armBays;
      const xa = hingeX + (armEndX - hingeX) * t0;
      const xb = hingeX + (armEndX - hingeX) * t1;
      const za = zAt(t0);
      const zb = zAt(t1);
      const ha = hAt(t0);
      const hb = hAt(t1);
      const flip = bay % 2 === 0 ? 1 : -1;
      strut(chopstickArms, xa, armY + flip * ha, za - side * armHalfW, xb, armY - flip * hb, zb - side * armHalfW, 0.20, palette.steelWarm, 'chopstick-lattice-web');
      strut(chopstickArms, xa, armY - flip * ha, za + side * armHalfW, xb, armY + flip * hb, zb + side * armHalfW, 0.20, palette.steelWarm, 'chopstick-lattice-web');
      strut(chopstickArms, xa, armY + ha, za - flip * armHalfW, xb, armY + hb, zb + flip * armHalfW, 0.18, palette.steelDark, 'chopstick-lattice-web');
      strut(chopstickArms, xa, armY - ha, za + flip * armHalfW, xb, armY - hb, zb - flip * armHalfW, 0.18, palette.steelDark, 'chopstick-lattice-web');
    }
    box(chopstickArms, 14.5, 0.48, 0.56, palette.steelDark, -2.2, armY + 0.05, zAt(0.64) - side * (armHalfW + 0.34), 'chopstick-catch-rail');
    box(chopstickArms, 13.8, 0.12, 0.38, palette.steel, -2.2, armY + 0.33, zAt(0.64) - side * (armHalfW + 0.34), 'chopstick-track-cap');
  }
  carriage.add(chopstickArms);
  group.add(carriage);

  // Lower Ship Quick Disconnect (SQD) triangular-truss umbilical arm.
  const qdArm = new kit.THREE.Group();
  qdArm.name = 'ship-qd-arm';
  qdArm.position.set(0, 46, 0);
  const qdStart = towerX + towerHalf + 0.9;
  const qdEnd = -3.8;
  box(qdArm, 1.8, 7.2, 2.0, palette.steelRaw, qdStart - 0.35, 0, 0, 'qd-arm-hinge-block');
  strut(qdArm, qdStart, 3.2, 0, qdEnd, 0.65, 0, 0.36, palette.steelRaw, 'qd-arm-top-chord');
  strut(qdArm, qdStart, -3.2, 0.72, qdEnd, -0.65, 0.72, 0.32, palette.steelRaw, 'qd-arm-bottom-chord');
  strut(qdArm, qdStart, -3.2, -0.72, qdEnd, -0.65, -0.72, 0.32, palette.steelRaw, 'qd-arm-bottom-chord');
  const qdBays = 7;
  for (let bay = 0; bay <= qdBays; bay += 1) {
    const t = bay / qdBays;
    const x = qdStart + (qdEnd - qdStart) * t;
    const yTop = 3.2 + (0.65 - 3.2) * t;
    const yBot = -3.2 + (-0.65 + 3.2) * t;
    for (const zSide of [-0.72, 0.72]) {
      strut(qdArm, x, yBot, zSide, x, yTop, 0, 0.20, palette.steelWarm, 'qd-arm-web-post');
    }
    strut(qdArm, x, yBot, -0.72, x, yBot, 0.72, 0.16, palette.steelDark, 'qd-arm-bottom-tie');
    if (bay < qdBays) {
      const t1 = (bay + 1) / qdBays;
      const xb = qdStart + (qdEnd - qdStart) * t1;
      const yTopB = 3.2 + (0.65 - 3.2) * t1;
      const yBotB = -3.2 + (-0.65 + 3.2) * t1;
      const flip = bay % 2 === 0 ? 1 : -1;
      strut(qdArm, x, flip > 0 ? yBot : yTop, 0.72, xb, flip > 0 ? yTopB : yBotB, 0, 0.18, palette.steelDark, 'qd-arm-web');
      strut(qdArm, x, flip > 0 ? yTop : yBot, 0, xb, flip > 0 ? yBotB : yTopB, -0.72, 0.18, palette.steelDark, 'qd-arm-web');
    }
  }
  const pipeLen = Math.abs(qdEnd - qdStart) - 0.5;
  for (const zPipe of [-0.24, 0.24]) {
    const pipe = cyl(qdArm, 0.16, 0.16, pipeLen, 10, palette.steel, (qdStart + qdEnd) / 2, -0.18, zPipe, 'qd-cryo-pipe');
    pipe.rotation.z = Math.PI / 2;
  }
  box(qdArm, 1.1, 1.8, 2.2, palette.steelRaw, qdEnd, 0, 0, 'qd-arm-head');
  box(qdArm, 0.36, 1.25, 1.35, palette.steelDark, qdEnd - 0.18, 0, 0, 'qd-clamp-hood');
  group.add(qdArm);

  // Real OLM pier + tower-column floodlights aimed at the launch mount/chopsticks.
  const floodlights = [];
  for (const sx of [-1, 1]) {
    floodlights.push(floodlight(group, {
      x: sx * 13.6, y: 13.2, z: 0,
      aimX: 0, aimY: 16, aimZ: 0,
      color: 0xfff1d6, intensity: 460, distance: 130, angle: 0.85,
      castShadow: false, bulbRadius: 0.48,
    }));
    floodlights.push(floodlight(group, {
      x: towerX + towerHalf + 1.4, y: 44, z: sx * 4.2,
      aimX: 0, aimY: 20, aimZ: 0,
      color: 0xfff1d6, intensity: 620, distance: 190, angle: 0.78,
      castShadow: true, bulbRadius: 0.58,
    }));
  }

  // Compatibility placeholders only: zero Falcon 9 clamps, tank farm or lightning masts underneath.
  const tankFarm = new kit.THREE.Group();
  const masts = [
    { x: 0, z: 0, mast: null, beacon: null },
    { x: 0, z: 0, mast: null, beacon: null },
    { x: 0, z: 0, mast: null, beacon: null },
    { x: 0, z: 0, mast: null, beacon: null },
  ];
  const clamps = [];

  const parts = {
    apron, apronRim, pedestal: olm, clamps, strongback: tower, masts, tankFarm,
    olm, tower, carriage, chopstickArms, qdArm, sqdArm: qdArm, tableRing,
    mechazilla: tower, fssTower: null, floodlights,
  };
  group.userData = { assetType: 'mechazilla', parts };
  return { group, assetType: 'mechazilla', animation: null };
}

/* ── Landing Zone (LZ-1/LZ-2/LZ-4) ───────────────────────────────────────── */

export function buildLandingZoneAsset(site, ctx) {
  const kit = createKit(site, ctx);
  const { palette, box, cyl, sphere, latheRing, floodlight } = kit;
  const group = new kit.THREE.Group();
  group.name = 'ground-landing-zone';

  // Circular concrete apron r = 44 m + raised pad r = 26 m with top flush at y = 0.5 m.
  const apron = cyl(group, 44, 44, 0.4, 56, palette.concreteTex, 0, -0.2, 0, 'lz-apron');
  const pad = cyl(group, 26, 26, 0.5, 56, palette.concrete, 0, 0.25, 0, 'lz-pad');
  const targetRing = latheRing(group, 21.0, 23.4, 0.08, palette.whitePaint, 0, 0.5, 0, 'lz-target-ring');

  // Hazard perimeter ring: 24 alternating orange / black paint segments.
  const hazardSegments = [];
  const hazardCount = 24;
  for (let k = 0; k < hazardCount; k += 1) {
    const a = (TWO_PI * k) / hazardCount;
    const seg = box(
      group, 5.4, 0.07, 1.15, k % 2 === 0 ? palette.hazard : palette.hazardDark,
      Math.cos(a) * 24.7, 0.52, Math.sin(a) * 24.7, 'lz-hazard-ring-segment',
    );
    seg.rotation.y = -a - Math.PI / 2;
    hazardSegments.push(seg);
  }

  // Painted outer target ring + inner bullseye + X + 4 ZADS diamond markers.
  const bullseyeRing = latheRing(group, 10.2, 12.0, 0.08, palette.whitePaint, 0, 0.52, 0, 'lz-bullseye-ring');
  const cross = [];
  for (const angle of [Math.PI / 4, -Math.PI / 4]) {
    const bar = box(group, 2.3, 0.1, 19.5, palette.whitePaint, 0, 0.55, 0, 'lz-target-cross-bar');
    bar.rotation.y = angle;
    cross.push(bar);
  }
  const marks = [];
  for (let k = 0; k < 4; k += 1) {
    const a = Math.PI / 4 + (Math.PI / 2) * k;
    const mark = box(group, 1.6, 0.06, 3.2, palette.darkPaint, Math.cos(a) * 5.2, 0.54, Math.sin(a) * 5.2, 'lz-mark');
    mark.rotation.y = -a + Math.PI / 4;
    marks.push(mark);
  }

  // 4 perimeter floodlight pylons.
  const floodlights = [];
  for (let k = 0; k < 4; k += 1) {
    const angle = Math.PI / 4 + (Math.PI / 2) * k;
    const x = Math.cos(angle) * 35;
    const z = Math.sin(angle) * 35;
    box(group, 1.8, 1.0, 1.8, palette.concreteDark, x, 0.5, z, 'floodlight-plinth');
    const pole = cyl(group, 0.32, 0.52, 14, 8, palette.steelWarm, x, 7, z, 'floodlight-pylon');
    const head = box(group, 2.4, 0.9, 0.6, palette.light, x * 0.94, 13.6, z * 0.94, 'floodlight-head');
    head.rotation.y = -angle;
    const fixture = floodlight(group, {
      x: x * 0.94, y: 13.6, z: z * 0.94,
      aimX: 0, aimY: 0.5, aimZ: 0,
      color: 0xfff1d6, intensity: 520, distance: 150, angle: 0.8,
      castShadow: k < 2, bulbRadius: 0.52,
    });
    floodlights.push({ x, z, pole, head, fixture });
  }

  // 7-segment concrete blast berm arc on the far side of the pad.
  const bermSegments = [];
  for (let k = 0; k < 7; k += 1) {
    const angle = ((128 + k * 17.2) * Math.PI) / 180;
    const x = Math.cos(angle) * 39;
    const z = Math.sin(angle) * 39;
    const seg = box(group, 9.4, 2.6, 3.2, palette.concreteDark, x, 1.3, z, 'lz-blast-berm');
    seg.rotation.y = -angle - Math.PI / 2;
    bermSegments.push(seg);
  }

  // Small telemetry equipment shelter with glowing window, antenna & beacon.
  const shelter = new kit.THREE.Group();
  shelter.name = 'lz-telemetry-shelter';
  shelter.position.set(29, 0, -25);
  shelter.rotation.y = 0.6;
  box(shelter, 8.2, 3.2, 5.4, palette.steelDark, 0, 1.6, 0, 'shelter-body');
  box(shelter, 8.8, 0.35, 6.0, palette.steelRaw, 0, 3.37, 0, 'shelter-roof');
  box(shelter, 1.5, 2.3, 0.16, palette.trench, -1.6, 1.2, 2.77, 'shelter-door');
  const windowLight = box(shelter, 2.0, 0.7, 0.14, palette.light, 1.7, 2.2, 2.77, 'shelter-window');
  cyl(shelter, 0.1, 0.14, 4.4, 6, palette.steelWarm, 3.4, 5.6, -2.2, 'shelter-antenna');
  sphere(shelter, 0.22, palette.beacon, 3.4, 7.86, -2.2, 'shelter-beacon');
  group.add(shelter);

  const parts = {
    apron, pad, targetRing, cross, hazardSegments, floodlights, bermSegments,
    shelter, windowLight, bullseyeRing, marks,
  };
  group.userData = { assetType: 'landingZone', parts };
  return { group, assetType: 'landingZone', animation: null };
}

/* ── Autonomous Spaceport Drone Ship (ASDS) ───────────────────────────────── */

export function buildDroneshipAsset(site, ctx) {
  const kit = createKit(site, ctx);
  const {
    palette, box, cyl, sphere, strut, latheRing, floodlight,
    includeStudioOcean, includeRadarRing,
  } = kit;
  const group = new kit.THREE.Group();
  group.name = 'ground-droneship';

  // Animated dark Atlantic ocean disc + ripple rings (Ground Control studio only).
  let ocean = null;
  if (includeStudioOcean) {
    ocean = new kit.THREE.Group();
    ocean.name = 'atlantic-ocean';
    cyl(ocean, 300, 300, 0.5, 64, palette.oceanDeep, 0, -1.35, 0, 'ocean-floor');
    cyl(ocean, 280, 280, 0.18, 84, palette.ocean, 0, -0.25, 0, 'ocean-surface');
    latheRing(ocean, 66, 67.6, 0.06, palette.ripple, 0, 0.01, 0, 'ocean-ripple-ring');
    latheRing(ocean, 82, 84.2, 0.06, palette.ripple, 0, 0.01, 0, 'ocean-ripple-ring');
    group.add(ocean);
  }

  // 91 x 52 m cantilevered wing-wall deck over a 32 m lower marine hull.
  const length = isNum(site?.deckLengthM) ? site.deckLengthM : 91;
  const width = isNum(site?.deckWidthM) ? site.deckWidthM : 52;
  const deckY = isNum(site?.contactAltM) ? site.contactAltM : 6.0;
  const deckStrips = 1.1;
  const lowerWidth = 32;
  const lowerHeight = Math.max(1.2, deckY - deckStrips);

  const barge = new kit.THREE.Group();
  barge.name = 'asds-barge';
  const bargeBaseY = 0;
  barge.position.y = bargeBaseY;
  group.add(barge);

  // Lower hull + rust-red antifouling waterline band.
  const lowerHull = box(
    barge, lowerWidth, lowerHeight, length, palette.hullDeep,
    0, lowerHeight / 2, 0, 'barge-lower-hull',
  );
  const antifouling = box(
    barge, lowerWidth + 0.6, 1.2, length + 0.6, palette.antifouling,
    0, 0.6, 0, 'barge-antifouling-band',
  );

  // Full-width 52 x 91 m deck slab: deck top at y = deckY (contactAltM).
  const hull = box(
    barge, width, deckStrips, length, palette.deck,
    0, deckY - deckStrips / 2, 0, 'asds-deck-hull',
  );
  const deckSlab = hull;

  // White/light-grey outer wing-wall fascia + 12 angled gusset ribs per side.
  const wingRibs = [];
  for (const sx of [-1, 1]) {
    box(
      barge, 0.55, 1.55, length - 0.6, palette.wingWhite,
      sx * (width / 2 - 0.28), deckY - 0.68, 0, 'wing-wall-fascia',
    );
    for (let i = 0; i < 12; i += 1) {
      const z = -40.5 + (81 * i) / 11;
      wingRibs.push(strut(
        barge,
        sx * (lowerWidth / 2 + 0.1), deckY - 2.35, z,
        sx * (width / 2 - 0.7), deckY - deckStrips - 0.05, z,
        0.34, palette.steelDark, 'wing-wall-gusset-rib',
      ));
    }
  }

  // Striped hazard coaming + perimeter safety stanchions.
  const hazardStrips = [];
  for (const sx of [-1, 1]) {
    hazardStrips.push(box(barge, 0.55, 0.2, length - 2.2, palette.hazardDark, sx * (width / 2 - 1.35), deckY + 0.08, 0, 'hazard-coaming'));
    for (let z = -42; z <= 42; z += 7) {
      box(barge, 0.5, 0.14, 3.0, palette.hazard, sx * (width / 2 - 1.35), deckY + 0.1, z, 'hazard-strip');
      box(barge, 0.16, 1.0, 0.16, palette.steelRaw, sx * (width / 2 - 0.62), deckY + 0.5, z, 'deck-stanchion');
    }
  }
  for (const sz of [-1, 1]) {
    hazardStrips.push(box(barge, width - 2.2, 0.2, 0.55, palette.hazardDark, 0, deckY + 0.08, sz * (length / 2 - 1.35), 'hazard-coaming'));
    for (let x = -19; x <= 19; x += 7) {
      box(barge, 3.0, 0.14, 0.5, palette.hazard, x, deckY + 0.1, sz * (length / 2 - 1.35), 'hazard-strip');
    }
  }

  // Bold SpaceX white landing target rings + stylised X + central exhaust scorch.
  const targetRing = latheRing(barge, 14.4, 16.2, 0.08, palette.whitePaint, 0, deckY + 0.05, 0, 'deck-target-ring-outer');
  latheRing(barge, 7.4, 8.5, 0.08, palette.whitePaint, 0, deckY + 0.06, 0, 'deck-target-ring-inner');
  const scorch = cyl(barge, 4.4, 4.8, 0.04, 28, palette.hazardDark, 0, deckY + 0.035, 0, 'deck-exhaust-scorch');
  const cross = [];
  for (const angle of [Math.PI / 4, -Math.PI / 4]) {
    const bar = box(barge, 2.6, 0.12, 21, palette.whitePaint, 0, deckY + 0.1, 0, 'deck-target-x');
    bar.rotation.y = angle;
    cross.push(bar);
  }

  // Heavy 38 m x 4.8 m steel blast walls at BOTH bow and stern with braces + caps.
  const blastWalls = [];
  let blastShield = null;
  for (const sz of [-1, 1]) {
    const wallZ = sz * 31;
    const wall = box(barge, 38, 4.8, 1.0, palette.steelDark, 0, deckY + 2.4, wallZ, 'blast-wall');
    box(barge, 39.4, 0.32, 1.3, palette.steelRaw, 0, deckY + 4.86, wallZ, 'blast-wall-cap');
    blastWalls.push(wall);
    if (sz === 1) blastShield = wall;
    for (let i = 0; i < 6; i += 1) {
      const x = -15 + i * 6;
      strut(barge, x, deckY + 4.4, wallZ + sz * 0.5, x, deckY + 0.15, wallZ + sz * 3.2, 0.34, palette.steelDark, 'blast-wall-brace');
      strut(barge, x, deckY + 2.2, wallZ + sz * 0.5, x, deckY + 0.15, wallZ + sz * 2.0, 0.26, palette.steelRaw, 'blast-wall-brace');
    }
  }

  // Aft equipment deck: Octagrabber garage + robot.
  const garage = new kit.THREE.Group();
  garage.name = 'octagrabber-blast-garage';
  garage.position.set(0, deckY, 39.0);
  box(garage, 7.4, 3.2, 5.2, palette.steelDark, 0, 1.6, 0, 'garage-body');
  box(garage, 6.8, 0.5, 4.8, palette.steelRaw, 0, 3.35, 0, 'garage-sloped-roof');
  box(garage, 4.6, 2.2, 0.18, palette.trench, 0, 1.3, 2.62, 'garage-door');
  box(garage, 7.5, 0.3, 0.35, palette.hazard, 0, 3.02, 2.62, 'garage-hazard-stripe');
  barge.add(garage);

  const octagrabber = new kit.THREE.Group();
  octagrabber.name = 'octagrabber-robot';
  octagrabber.position.set(0, deckY, 34.2);
  cyl(octagrabber, 2.3, 2.3, 1.1, 8, palette.steelDark, 0, 0.55, 0, 'octagrabber-body');
  cyl(octagrabber, 1.2, 1.5, 0.35, 8, palette.hazard, 0, 1.28, 0, 'octagrabber-top');
  for (let k = 0; k < 4; k += 1) {
    const a = Math.PI / 4 + (Math.PI / 2) * k;
    const arm = box(octagrabber, 1.9, 0.28, 0.42, palette.steelWarm, Math.cos(a) * 2.6, 0.45, Math.sin(a) * 2.6, 'octagrabber-arm');
    arm.rotation.y = -a;
  }
  barge.add(octagrabber);

  // 2 aft generator/hydraulic containers + 2 bow power containers = 4 total.
  const containers = [];
  for (const sx of [-1, 1]) {
    const container = new kit.THREE.Group();
    container.name = 'generator-container';
    container.position.set(sx * 15.5, deckY, 38.6);
    box(container, 8, 2.8, 4.4, palette.container, 0, 1.4, 0, 'container-body');
    box(container, 6.4, 0.18, 3.2, palette.steelDark, 0, 2.88, 0, 'container-roof-vent');
    box(container, 3.0, 0.4, 0.14, palette.light, 0, 1.7, 2.24, 'container-status-light');
    barge.add(container);
    containers.push(container);
  }
  for (const sx of [-1, 1]) {
    const container = new kit.THREE.Group();
    container.name = 'power-container';
    container.position.set(sx * 15.5, deckY, -38.6);
    box(container, 8, 2.8, 4.4, palette.container, 0, 1.4, 0, 'container-body');
    box(container, 6.4, 0.18, 3.2, palette.steelDark, 0, 2.88, 0, 'container-roof-vent');
    box(container, 3.0, 0.4, 0.14, palette.light, 0, 1.7, -2.24, 'container-status-light');
    barge.add(container);
    containers.push(container);
  }

  // Bow deck hydraulic winch/reel + davit crane.
  const winch = new kit.THREE.Group();
  winch.name = 'hydraulic-winch-housing';
  winch.position.set(0, deckY, -38.6);
  box(winch, 7.2, 1.4, 4.2, palette.steelDark, 0, 0.7, 0, 'winch-skid');
  const reel = cyl(winch, 1.7, 1.7, 3.4, 16, palette.steelRaw, 0, 2.4, 0, 'winch-reel');
  reel.rotation.z = Math.PI / 2;
  barge.add(winch);

  const davit = new kit.THREE.Group();
  davit.name = 'deck-davit-crane';
  davit.position.set(20.5, deckY, -41.0);
  cyl(davit, 0.32, 0.42, 5.2, 10, palette.steelRaw, 0, 2.6, 0, 'davit-column');
  strut(davit, 0, 4.8, 0, -5.6, 6.2, 1.2, 0.3, palette.steelWarm, 'davit-boom');
  cyl(davit, 0.06, 0.06, 2.6, 6, palette.steelDark, -5.2, 4.9, 1.1, 'davit-cable');
  barge.add(davit);

  // 2 white Starlink/satcom radomes + radar/telemetry mast.
  const radomes = [];
  for (const sx of [-1, 1]) {
    const radome = new kit.THREE.Group();
    radome.name = 'satcom-radome';
    radome.position.set(sx * 21.0, deckY, 37.4);
    cyl(radome, 0.55, 0.75, 2.4, 10, palette.wingWhite, 0, 1.2, 0, 'radome-pedestal');
    sphere(radome, 1.55, palette.white, 0, 3.9, 0, 'radome-sphere');
    barge.add(radome);
    radomes.push(radome);
  }
  const radarMast = new kit.THREE.Group();
  radarMast.name = 'radar-telemetry-mast';
  radarMast.position.set(8.4, deckY, 41.4);
  cyl(radarMast, 0.16, 0.24, 6.2, 8, palette.steelWarm, 0, 3.1, 0, 'radar-mast');
  box(radarMast, 2.4, 0.22, 0.22, palette.steelRaw, 0, 6.1, 0, 'radar-antenna-bar');
  sphere(radarMast, 0.3, palette.beacon, 0, 6.5, 0, 'radar-beacon');
  barge.add(radarMast);

  // 4 iconic corner Thrustmaster azimuth thruster pods on cantilevered outrigger sponsons.
  const thrusters = [];
  for (const sx of [-1, 1]) {
    for (const sz of [-1, 1]) {
      const pod = new kit.THREE.Group();
      pod.name = 'azimuth-thruster';
      pod.position.set(sx * 25.5, 0, sz * 41.5);
      box(pod, 4.8, 1.0, 6.4, palette.hull, 0, deckY - 0.55, 0, 'outrigger-sponson');
      box(pod, 3.8, 2.4, 4.6, palette.hazard, 0, deckY + 1.2, 0, 'thrustmaster-powerpack');
      box(pod, 3.2, 0.35, 4.0, palette.steelDark, 0, deckY + 2.45, 0, 'thrustmaster-powerpack-roof');
      box(pod, 0.5, 1.1, 1.4, palette.hazardDark, sx * -1.92, deckY + 1.2, 0, 'thrustmaster-intake');
      const shaftBottom = -2.6;
      const shaftHeight = deckY - shaftBottom;
      cyl(pod, 0.55, 0.55, shaftHeight, 12, palette.steelDark, 0, (deckY + shaftBottom) / 2, 0, 'thruster-shaft-column');
      cyl(pod, 2.0, 1.9, 2.3, 18, palette.steelDark, 0, shaftBottom, 0, 'kort-nozzle');
      cyl(pod, 1.75, 1.75, 0.28, 18, palette.steelRaw, 0, shaftBottom + 1.1, 0, 'kort-nozzle-cap');
      box(pod, 2.8, 0.24, 0.5, palette.steelWarm, 0, shaftBottom, 0, 'thruster-blade');
      barge.add(pod);
      thrusters.push(pod);
    }
  }

  // 4 corner deck floodlight masts aimed at the landing X + 2 blast-wall work lamps.
  const floodlightMasts = [];
  const lightCorners = [[-23.8, -29.5], [23.8, -29.5], [-23.8, 29.5], [23.8, 29.5]];
  for (let k = 0; k < lightCorners.length; k += 1) {
    const [lx, lz] = lightCorners[k];
    cyl(barge, 0.2, 0.32, 8.4, 10, palette.steelWarm, lx, deckY + 4.2, lz, 'floodlight-mast');
    box(barge, 0.6, 0.3, 0.6, palette.steelDark, lx, deckY + 8.35, lz, 'floodlight-mast-head');
    floodlight(barge, {
      x: lx, y: deckY + 8.5, z: lz,
      aimX: 0, aimY: deckY, aimZ: 0,
      color: 0xfff1d6, intensity: 520, distance: 150, angle: 0.78,
      castShadow: k < 2, bulbRadius: 0.52,
    });
    floodlightMasts.push({ x: lx, z: lz });
  }
  for (const sx of [-1, 1]) {
    floodlight(barge, {
      x: sx * 11.5, y: deckY + 4.6, z: 32.4,
      aimX: 0, aimY: deckY + 1.0, aimZ: 38.2,
      color: 0xffd9a0, intensity: 260, distance: 90, angle: 0.85,
      castShadow: false, bulbRadius: 0.4,
    });
  }

  // Corner navigation beacon masts.
  for (const sx of [-1, 1]) {
    for (const sz of [-1, 1]) {
      const x = sx * 23.6;
      const z = sz * 43.6;
      cyl(barge, 0.1, 0.14, 3.4, 6, palette.steelWarm, x, deckY + 1.7, z, 'nav-mast');
      sphere(barge, 0.28, sx * sz > 0 ? palette.beacon : palette.amberLight, x, deckY + 3.6, z, 'nav-beacon');
    }
  }

  // Pulsing dynamic-stationing radar ring (Ground Control dynamic ASDS only).
  let radarGroup = null;
  let radarMats = null;
  if (includeRadarRing) {
    radarGroup = new kit.THREE.Group();
    radarGroup.name = 'dynamic-stationing-radar';
    radarGroup.position.set(0, 0.05, 0);
    latheRing(radarGroup, 50.5, 53.5, 0.18, palette.radar, 0, 0, 0, 'dynamic-stationing-radar-ring');
    latheRing(radarGroup, 56.5, 59.0, 0.12, palette.radarOuter, 0, 0.02, 0, 'dynamic-stationing-radar-halo');
    for (let k = 0; k < 24; k += 1) {
      const a = (TWO_PI * k) / 24;
      const tick = box(
        radarGroup, k % 6 === 0 ? 4.2 : 2.0, 0.2, k % 6 === 0 ? 0.62 : 0.34,
        palette.radarTick, Math.cos(a) * 54.6, 0.2, Math.sin(a) * 54.6, 'dynamic-radar-tick',
      );
      tick.rotation.y = -a - Math.PI / 2;
    }
    for (let k = 0; k < 4; k += 1) {
      const a = (Math.PI / 2) * k;
      const marker = box(radarGroup, 1.2, 0.42, 1.2, palette.cyan, Math.cos(a) * 53.0, 0.34, Math.sin(a) * 53.0, 'dynamic-radar-node');
      marker.rotation.y = -a;
    }
    group.add(radarGroup);
    radarMats = [palette.radar, palette.radarOuter];
  }

  const parts = {
    ocean, barge, hull, deckSlab, lowerHull, antifouling, hazardStrips, targetRing, cross, scorch,
    wingRibs, blastWalls, blastShield, thrusters, garage, octagrabber, containers,
    winch, davit, radomes, radarMast, floodlightMasts, radarRing: radarGroup,
  };
  group.userData = { assetType: 'droneship', parts };
  return {
    group,
    assetType: 'droneship',
    animation: { ocean, barge, bargeBaseY, radarGroup, radarMats },
  };
}

export const GROUND_ASSET_BUILDERS = Object.freeze({
  strongback: buildStrongbackPadAsset,
  'heavy-strongback': buildHeavyStrongbackPadAsset,
  mechazilla: buildMechazillaPadAsset,
  landingZone: buildLandingZoneAsset,
  droneship: buildDroneshipAsset,
});
