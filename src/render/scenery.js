/**
 * S21/M1-FIX-3 Photorealistic Base Scenery — data-driven SpaceX launch pads, landing zones & droneships.
 *
 * Everything is built from `data/sites.json` through `createSitesRegistry()`: zero hardcoded site
 * IDs, injected `THREE`, and read-only on `sim.state`. Features an open white/light-grey steel
 * lattice truss Transporter-Erector strongback with upper umbilical cradle, concrete flame trench
 * & hold-down clamps, spherical Hortonsphere LOX/RP-1 tank farm, detailed lightning masts with
 * aviation beacons, and procedural concrete weathering textures.
 */

import { earthRotationAngle, siteEciPosition, siteToEciVector } from '../frames/frames.js';
import { measureBody } from '../sim/events.js';

const DEFAULT_OPTIONS = Object.freeze({
  enabled: true,
  pads: true,
  landingZones: true,
  droneships: true,
  showoffVehicles: false,
  cullAltitudeM: 150000,
});

export const SCENERY_DEFAULT_OPTIONS = DEFAULT_OPTIONS;

const COLORS = Object.freeze({
  apron: 0x7a7e82,
  pedestal: 0x5c6066,
  trench: 0x1e2228,
  steel: 0xd4dae2,
  steelDark: 0x626b76,
  strongbackTip: 0x9aa3ae,
  mast: 0xb8c0c9,
  beacon: 0xff3b30,
  tank: 0xf0f4f8,
  lzPad: 0x6e737a,
  lzRing: 0xe6ebf0,
  lzCross: 0xf4f7fa,
  hull: 0x1d232b,
  hazard: 0xf59f00,
  deckRing: 0xe9ecef,
  deckCross: 0xf8f9fa,
  container: 0x3b424a,
  rocket: 0xeff3f7,
  rocketDark: 0x181c22,
  displayStand: 0x4b525c,
});

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

function createConcreteTexture(THREE) {
  if (typeof document === 'undefined' || !document.createElement || !THREE.CanvasTexture) return null;
  const c = document.createElement('canvas');
  c.width = 512;
  c.height = 512;
  const ctx = c.getContext?.('2d');
  if (!ctx) return null;
  ctx.fillStyle = '#8b8f94';
  ctx.fillRect(0, 0, 512, 512);
  // Subtle concrete expansion joint grid
  ctx.strokeStyle = 'rgba(55, 58, 64, 0.35)';
  ctx.lineWidth = 2;
  for (let i = 0; i <= 512; i += 64) {
    ctx.beginPath(); ctx.moveTo(i, 0); ctx.lineTo(i, 512); ctx.stroke();
    ctx.beginPath(); ctx.moveTo(0, i); ctx.lineTo(512, i); ctx.stroke();
  }
  // Subtle blast scorch radial gradient near center
  const scorch = ctx.createRadialGradient(256, 256, 12, 256, 256, 170);
  scorch.addColorStop(0, 'rgba(28, 26, 24, 0.72)');
  scorch.addColorStop(0.45, 'rgba(48, 46, 44, 0.28)');
  scorch.addColorStop(1, 'rgba(48, 46, 44, 0)');
  ctx.fillStyle = scorch;
  ctx.fillRect(0, 0, 512, 512);
  // Fine weathered aggregate noise (deterministic LCG)
  let s = 1337;
  for (let i = 0; i < 4500; i += 1) {
    s = (s * 1664525 + 1013904223) >>> 0;
    const x = s & 511;
    s = (s * 1664525 + 1013904223) >>> 0;
    const y = s & 511;
    const shade = (s & 1) ? 'rgba(220,224,228,0.08)' : 'rgba(30,32,36,0.09)';
    ctx.fillStyle = shade;
    ctx.fillRect(x, y, 2, 2);
  }
  const tex = new THREE.CanvasTexture(c);
  if (THREE.SRGBColorSpace !== undefined) tex.colorSpace = THREE.SRGBColorSpace;
  tex.needsUpdate = true;
  return tex;
}

export function createSceneryManager({ THREE, scene = null, sites = null, options = {} } = {}) {
  if (!THREE) throw new TypeError('createSceneryManager: THREE must be injected');
  if (!THREE.Group || !THREE.Mesh) throw new TypeError('createSceneryManager: the injected THREE is missing Group/Mesh');

  const opts = { ...DEFAULT_OPTIONS, ...(isObject(options) ? options : {}) };
  const rootGroup = new THREE.Group();
  rootGroup.name = 'base-scenery';
  scene?.add?.(rootGroup);

  const geometries = [];
  const materials = [];
  const entries = [];
  const concreteTex = createConcreteTexture(THREE);
  const siteList = Array.isArray(sites?.sites) ? [...sites.sites] : [];
  let culled = false;
  let disposed = false;

  const _siteEci = new Float64Array(3);
  const _siteRender = new Float64Array(3);
  const _eastEnu = new Float64Array(3);
  const _northEnu = new Float64Array(3);
  const _upEnu = new Float64Array(3);
  const _eci = new Float64Array(3);
  const _east = new Float64Array(3);
  const _north = new Float64Array(3);
  const _up = new Float64Array(3);

  function material(color, extra = {}) {
    const mat = new THREE.MeshStandardMaterial({ color, roughness: 0.78, metalness: 0.12, ...extra });
    materials.push(mat);
    return mat;
  }

  function mesh(geometry, color, extra) {
    geometries.push(geometry);
    return new THREE.Mesh(geometry, material(color, extra));
  }

  function box(parent, width, height, depth, color, x = 0, y = 0, z = 0, extra = {}) {
    const node = mesh(new THREE.BoxGeometry(width, height, depth), color, extra);
    node.position.set(x, y, z);
    parent.add(node);
    return node;
  }

  function disc(parent, radius, thickness, color, x = 0, y = 0, z = 0, segments = 40, extra = {}) {
    const node = mesh(new THREE.CylinderGeometry(radius, radius, thickness, segments), color, extra);
    node.position.set(x, y, z);
    parent.add(node);
    return node;
  }

  function pole(parent, radiusTop, radiusBottom, height, color, x = 0, y = 0, z = 0, extra = {}) {
    const node = mesh(new THREE.CylinderGeometry(radiusTop, radiusBottom, height, 10), color, extra);
    node.position.set(x, y, z);
    parent.add(node);
    return node;
  }

  /** Place a diagonal strut between two 3D points (x1,y1,z1) -> (x2,y2,z2). */
  function brace(parent, x1, y1, z1, x2, y2, z2, thickness, color, extra = {}) {
    const dx = x2 - x1;
    const dy = y2 - y1;
    const dz = z2 - z1;
    const len = Math.hypot(dx, dy, dz);
    if (len < 1e-4) return null;
    const node = mesh(new THREE.BoxGeometry(thickness, len, thickness), color, extra);
    node.position.set((x1 + x2) / 2, (y1 + y2) / 2, (z1 + z2) / 2);
    if (node.quaternion?.setFromUnitVectors && THREE.Vector3) {
      node.quaternion.setFromUnitVectors(
        new THREE.Vector3(0, 1, 0),
        new THREE.Vector3(dx / len, dy / len, dz / len),
      );
    }
    parent.add(node);
    return node;
  }

  function targetCross(parent, lengthM, barWidthM, color, y) {
    const bars = [];
    for (const angle of [Math.PI / 4, -Math.PI / 4]) {
      const bar = box(parent, lengthM, 0.08, barWidthM, color, 0, y, 0);
      bar.rotation.y = angle;
      bars.push(bar);
    }
    return bars;
  }

  function buildLaunchPad(site) {
    const group = new THREE.Group();
    group.name = `site:${site.id}`;

    // Textured concrete launch apron flush with y = 0.
    const apronMatExtra = concreteTex ? { map: concreteTex, roughness: 0.92, metalness: 0.04 } : { roughness: 0.92, metalness: 0.04 };
    disc(group, 42, 0.6, COLORS.apron, 0, -0.3, 0, 48, apronMatExtra);

    // Concrete launch mount pedestal spanning y = -5..0 (top flush at y = 0) + flame deflector trench.
    box(group, 15, 5, 15, COLORS.pedestal, 0, -2.5, 0, { roughness: 0.9, metalness: 0.06 });
    box(group, 8.5, 0.5, 24, COLORS.trench, 0, -0.22, 16, { roughness: 0.95, metalness: 0.05 });
    // Flame trench side concrete retaining walls.
    box(group, 1.2, 1.4, 22, COLORS.pedestal, -4.8, 0.5, 15);
    box(group, 1.2, 1.4, 22, COLORS.pedestal, 4.8, 0.5, 15);

    // Four heavy metallic hold-down clamp arms around pad center (r = 2.1 m).
    const clamps = [];
    for (let k = 0; k < 4; k += 1) {
      const angle = Math.PI / 4 + (Math.PI / 2) * k;
      const clamp = box(
        group, 0.55, 0.75, 1.2, COLORS.steelDark,
        Math.cos(angle) * 2.1, 0.375, Math.sin(angle) * 2.1,
        { roughness: 0.42, metalness: 0.72 },
      );
      clamp.rotation.y = -angle;
      clamp.name = 'hold-down-clamp';
      clamps.push(clamp);
    }

    // ---- 1:1 Open Steel Lattice Truss Transporter-Erector (Strongback) ----
    const strongback = new THREE.Group();
    strongback.name = 'strongback';
    strongback.position.set(0, 0, 7.2);
    group.add(strongback);

    const steelMat = { roughness: 0.48, metalness: 0.45 };
    const darkSteelMat = { roughness: 0.52, metalness: 0.55 };
    const sbW = 3.8;
    const sbD = 3.2;
    const sbH = 66;
    const bays = 12;
    const bayH = sbH / bays;
    const hw = sbW / 2;
    const hd = sbD / 2;

    // 4 main vertical corner steel box columns (light industrial SpaceX grey-white!).
    for (const sx of [-hw, hw]) {
      for (const sz of [-hd, hd]) {
        box(strongback, 0.36, sbH, 0.36, COLORS.steel, sx, sbH / 2, sz, steelMat);
      }
    }
    // Horizontal cross-members & diagonal lattice X-bracing on all 4 faces.
    for (let b = 0; b <= bays; b += 1) {
      const y = b * bayH;
      box(strongback, sbW, 0.24, 0.24, COLORS.steel, 0, y, -hd, steelMat);
      box(strongback, sbW, 0.24, 0.24, COLORS.steel, 0, y, hd, steelMat);
      box(strongback, 0.24, 0.24, sbD, COLORS.steel, -hw, y, 0, steelMat);
      box(strongback, 0.24, 0.24, sbD, COLORS.steel, hw, y, 0, steelMat);
      if (b < bays) {
        const yNext = (b + 1) * bayH;
        const flip = b % 2 === 0;
        // Front & back face diagonals
        brace(strongback, flip ? -hw : hw, y, -hd, flip ? hw : -hw, yNext, -hd, 0.16, COLORS.steel, steelMat);
        brace(strongback, flip ? hw : -hw, y, hd, flip ? -hw : hw, yNext, hd, 0.16, COLORS.steel, steelMat);
        // Left & right side diagonals
        brace(strongback, -hw, y, flip ? -hd : hd, -hw, yNext, flip ? hd : -hd, 0.16, COLORS.steel, steelMat);
        brace(strongback, hw, y, flip ? hd : -hd, hw, yNext, flip ? -hd : hd, 0.16, COLORS.steel, steelMat);
      }
    }
    // Upper Falcon 9 umbilical cradle arms & quick-disconnect hood reaching toward the rocket (-Z).
    box(strongback, 4.4, 2.2, 2.6, COLORS.steel, 0, 56, -2.2, steelMat);
    box(strongback, 0.6, 1.4, 4.4, COLORS.steel, -2.0, 56, -4.4, steelMat);
    box(strongback, 0.6, 1.4, 4.4, COLORS.steel, 2.0, 56, -4.4, steelMat);
    // Mid-height stage-2 umbilical swing arm.
    box(strongback, 0.8, 1.2, 5.2, COLORS.steelDark, 0, 44, -3.2, darkSteelMat);
    // Base hydraulic tilt hinge blocks & service pipe riser.
    box(strongback, 5.4, 3.2, 5.0, COLORS.pedestal, 0, 1.6, 0.4);
    pole(strongback, 0.35, 0.35, 62, COLORS.tank, 1.2, 31, 0, { roughness: 0.42, metalness: 0.25 });

    // ---- 4 Lightning Protection Masts with Concrete Plinths & Red Aviation Beacons ----
    const masts = [];
    for (const sx of [-1, 1]) {
      for (const sz of [-1, 1]) {
        const mx = sx * 32;
        const mz = sz * 32;
        box(group, 2.6, 2.2, 2.6, COLORS.pedestal, mx, 1.1, mz);
        masts.push(pole(group, 0.28, 0.78, 78, COLORS.mast, mx, 40, mz, steelMat));
        if (THREE.SphereGeometry) {
          const beacon = mesh(new THREE.SphereGeometry(0.45, 8, 6), COLORS.beacon, {
            emissive: COLORS.beacon,
            emissiveIntensity: 1.5,
            roughness: 0.3,
          });
          beacon.position.set(mx, 79.4, mz);
          group.add(beacon);
        }
      }
    }

    // ---- Propellant Tank Farm: White Hortonsphere + Horizontal Cryo Bullets on Support Legs ----
    const tankFarm = new THREE.Group();
    tankFarm.name = 'tank-farm';
    tankFarm.position.set(-58, 0, 0);
    group.add(tankFarm);
    const cryoMat = { roughness: 0.32, metalness: 0.14 };
    if (THREE.SphereGeometry) {
      const loxSphere = mesh(new THREE.SphereGeometry(6.8, 24, 16), COLORS.tank, cryoMat);
      loxSphere.position.set(0, 8.2, -14);
      tankFarm.add(loxSphere);
      for (let k = 0; k < 6; k += 1) {
        const a = (Math.PI * 2 * k) / 6;
        pole(tankFarm, 0.28, 0.34, 8.2, COLORS.steelDark, Math.cos(a) * 5.8, 4.1, -14 + Math.sin(a) * 5.8, darkSteelMat);
      }
    } else {
      disc(tankFarm, 3.4, 6.2, COLORS.tank, 0, 3.2, -14, 20);
    }
    for (const zOff of [2, 12]) {
      const bullet = pole(tankFarm, 2.6, 2.6, 18, COLORS.tank, 0, 3.8, zOff, cryoMat);
      bullet.rotation.z = Math.PI / 2;
      box(tankFarm, 1.2, 2.4, 4.6, COLORS.pedestal, -5.5, 1.2, zOff);
      box(tankFarm, 1.2, 2.4, 4.6, COLORS.pedestal, 5.5, 1.2, zOff);
    }

    // ---- Toggleable Showoff Vehicle ----
    const showoff = new THREE.Group();
    showoff.name = 'showoff-vehicle';
    showoff.position.set(45, 0, 0);
    showoff.visible = Boolean(opts.showoffVehicles);
    group.add(showoff);
    box(showoff, 7, 1, 7, COLORS.displayStand, 0, 0.5, 0);
    const fuselage = pole(showoff, 1.83, 1.83, 42, COLORS.rocket, 0, 22, 0);
    pole(showoff, 1.88, 1.88, 5, COLORS.rocketDark, 0, 28, 0);
    const nose = pole(showoff, 0.35, 2.5, 8, COLORS.rocket, 0, 47, 0);
    nose.rotation.x = 0;
    fuselage.name = 'showoff-fuselage';

    group.userData = {
      siteId: site.id,
      siteType: site.type,
      headingRad: site.heading ?? 0,
      parts: { apron: group.children[0], pedestal: group.children[1], clamps, strongback, masts, tankFarm, showoff },
      showoffGroup: showoff,
    };
    return { group, showoffGroup: showoff };
  }

  function buildLandingZone(site) {
    const group = new THREE.Group();
    group.name = `site:${site.id}`;
    const apronMatExtra = concreteTex ? { map: concreteTex, roughness: 0.9, metalness: 0.05 } : { roughness: 0.9, metalness: 0.05 };
    disc(group, 45, 0.5, COLORS.lzPad, 0, 0.25, 0, 48, apronMatExtra);
    disc(group, 34, 0.12, COLORS.lzRing, 0, 0.53, 0);
    disc(group, 31, 0.1, COLORS.lzPad, 0, 0.56, 0);
    const cross = targetCross(group, 24, 2.4, COLORS.lzCross, 0.62);

    const floodlights = [];
    for (const sx of [-1, 1]) {
      for (const sz of [-1, 1]) {
        floodlights.push(pole(group, 0.35, 0.55, 14, COLORS.mast, sx * 40, 7, sz * 40));
        box(group, 1.6, 0.6, 0.8, COLORS.lzCross, sx * 40, 14.2, sz * 40);
      }
    }

    group.userData = {
      siteId: site.id,
      siteType: site.type,
      headingRad: site.heading ?? 0,
      parts: { apron: group.children[0], targetRing: group.children[1], cross, floodlights },
    };
    return { group, showoffGroup: null };
  }

  function buildDroneship(site) {
    const group = new THREE.Group();
    group.name = `site:${site.id}`;
    const length = Number.isFinite(site.deckLengthM) ? site.deckLengthM : 91;
    const width = Number.isFinite(site.deckWidthM) ? site.deckWidthM : 52;
    const hullDepth = 4.5;
    const deckY = hullDepth;

    box(group, width, hullDepth, length, COLORS.hull, 0, hullDepth / 2, 0, { roughness: 0.68, metalness: 0.42 });
    const hazardStrips = [];
    hazardStrips.push(box(group, 1.2, 0.2, length, COLORS.hazard, -width / 2 + 0.6, deckY + 0.1, 0));
    hazardStrips.push(box(group, 1.2, 0.2, length, COLORS.hazard, width / 2 - 0.6, deckY + 0.1, 0));
    hazardStrips.push(box(group, width, 0.2, 1.2, COLORS.hazard, 0, deckY + 0.1, -length / 2 + 0.6));
    hazardStrips.push(box(group, width, 0.2, 1.2, COLORS.hazard, 0, deckY + 0.1, length / 2 - 0.6));

    const targetRing = disc(group, 16, 0.12, COLORS.deckRing, 0, deckY + 0.18, 0);
    disc(group, 13.5, 0.1, COLORS.hull, 0, deckY + 0.22, 0);
    const cross = targetCross(group, 18, 2, COLORS.deckCross, deckY + 0.28);

    const containers = [];
    for (const sx of [-1, 1]) {
      for (const sz of [-1, 1]) {
        containers.push(box(
          group, 4, 3, 3, COLORS.container,
          sx * (width / 2 - 4), deckY + 1.5, sz * (length / 2 - 4),
        ));
      }
    }
    const blastShield = box(group, width, 6, 1, COLORS.container, 0, deckY + 3, length / 2 - 0.5);

    group.userData = {
      siteId: site.id,
      siteType: site.type,
      headingRad: site.heading ?? 0,
      deckLengthM: length,
      deckWidthM: width,
      parts: { hull: group.children[0], hazardStrips, targetRing, cross, containers, blastShield },
    };
    return { group, showoffGroup: null };
  }

  const BUILDERS = Object.freeze({
    launchPad: buildLaunchPad,
    landingZone: buildLandingZone,
    droneship: buildDroneship,
  });

  for (const site of siteList) {
    const builder = BUILDERS[site.type];
    if (!builder) continue;
    const built = builder(site);
    rootGroup.add(built.group);
    entries.push({ site, group: built.group, showoffGroup: built.showoffGroup });
  }

  function categoryVisible(type) {
    if (type === 'launchPad') return Boolean(opts.pads);
    if (type === 'landingZone') return Boolean(opts.landingZones);
    if (type === 'droneship') return Boolean(opts.droneships);
    return false;
  }

  function applyVisibility() {
    rootGroup.visible = Boolean(opts.enabled) && !culled;
    for (const entry of entries) {
      const active = categoryVisible(entry.site.type);
      entry.group.visible = active;
      if (entry.showoffGroup) entry.showoffGroup.visible = active && Boolean(opts.showoffVehicles);
    }
  }

  function orientGroup(group, site, theta, origin) {
    const h = Number.isFinite(site.heading) ? site.heading : 0;
    const ch = Math.cos(h);
    const sh = Math.sin(h);
    _eastEnu[0] = ch; _eastEnu[1] = -sh; _eastEnu[2] = 0;
    _northEnu[0] = sh; _northEnu[1] = ch; _northEnu[2] = 0;
    _upEnu[0] = 0; _upEnu[1] = 0; _upEnu[2] = 1;
    siteToEciVector(_eci, site.frame, _eastEnu, theta);
    origin.eciDirToRenderDir(_east, _eci);
    siteToEciVector(_eci, site.frame, _northEnu, theta);
    origin.eciDirToRenderDir(_north, _eci);
    siteToEciVector(_eci, site.frame, _upEnu, theta);
    origin.eciDirToRenderDir(_up, _eci);

    if (THREE.Matrix4 && THREE.Vector3) {
      const basis = new THREE.Matrix4();
      basis.makeBasis(
        new THREE.Vector3(_east[0], _east[1], _east[2]),
        new THREE.Vector3(_up[0], _up[1], _up[2]),
        new THREE.Vector3(-_north[0], -_north[1], -_north[2]),
      );
      group.quaternion.setFromRotationMatrix(basis);
    } else if (group.quaternion?.setFromUnitVectors && THREE.Vector3) {
      group.quaternion.setFromUnitVectors(
        new THREE.Vector3(0, 1, 0),
        new THREE.Vector3(_up[0], _up[1], _up[2]),
      );
    }
  }

  function update(sim, focusBody, origin) {
    if (disposed) return { visible: false, activeSites: 0, showoffVehicles: Boolean(opts.showoffVehicles) };
    if (!origin || typeof origin.eciToRenderPos !== 'function') {
      throw new TypeError('scenery.update: an origin with eciToRenderPos() is required');
    }
    const altitude = focusBody ? measureBody(sim, focusBody).altitudeM : Infinity;
    culled = !(opts.enabled && altitude < opts.cullAltitudeM);
    applyVisibility();
    if (culled) return { visible: false, activeSites: 0, showoffVehicles: Boolean(opts.showoffVehicles) };

    const tick = sim?.state?.tick ?? 0;
    const theta = earthRotationAngle(tick, sim?.state?.theta0 ?? 0);
    let activeSites = 0;
    for (const entry of entries) {
      if (!entry.group.visible) continue;
      siteEciPosition(_siteEci, entry.site.frame, theta);
      origin.eciToRenderPos(_siteRender, _siteEci);
      entry.group.position.set(_siteRender[0], _siteRender[1], _siteRender[2]);
      orientGroup(entry.group, entry.site, theta, origin);
      activeSites += 1;
    }
    return { visible: true, activeSites, showoffVehicles: Boolean(opts.showoffVehicles) };
  }

  function setOptions(patch = {}) {
    if (!isObject(patch)) throw new TypeError('scenery.setOptions: patch must be an object');
    Object.assign(opts, patch);
    applyVisibility();
    return getOptions();
  }

  function getOptions() {
    return Object.freeze({ ...opts });
  }

  function setQuality(next = {}) {
    const shadows = Boolean(next?.shadows ?? next?.shadow ?? false);
    rootGroup.traverse?.((node) => {
      if (node && node.isMesh) {
        node.castShadow = shadows;
        node.receiveShadow = shadows;
      }
    });
    return Object.freeze({ shadows });
  }

  function getSiteGroup(siteId) {
    return entries.find((entry) => entry.site.id === siteId)?.group ?? null;
  }

  function listSiteIds() {
    return entries.map((entry) => entry.site.id);
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    scene?.remove?.(rootGroup);
    const seenGeometry = new Set(geometries);
    for (const geometry of seenGeometry) geometry.dispose?.();
    const seenMaterial = new Set(materials);
    for (const mat of seenMaterial) mat.dispose?.();
    concreteTex?.dispose?.();
    geometries.length = 0;
    materials.length = 0;
    entries.length = 0;
  }

  applyVisibility();

  return {
    rootGroup,
    update,
    setOptions,
    getOptions,
    setQuality,
    getSiteGroup,
    listSiteIds,
    dispose,
  };
}
