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
  hull: 0x182028,
  hullDeep: 0x10161c,
  deck: 0x2a3037,
  antifouling: 0x6b2622,
  wingWhite: 0xd9dfe4,
  hazard: 0xf59f00,
  deckRing: 0xe9ecef,
  deckCross: 0xf8f9fa,
  container: 0xd7dde2,
  containerDark: 0x3b4652,
  floodHousing: 0x4a525c,
  floodColor: 0xfff1d6,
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
  let shadowsEnabled = false;
  let currentLights = null;

  const _siteEci = new Float64Array(3);
  const _siteRender = new Float64Array(3);
  const _eastEnu = new Float64Array(3);
  const _northEnu = new Float64Array(3);
  const _upEnu = new Float64Array(3);
  const _eci = new Float64Array(3);
  const _east = new Float64Array(3);
  const _north = new Float64Array(3);
  const _up = new Float64Array(3);

  const materialCache = new Map();
  const floodlightMatCache = new Map();

  function floodlightMaterials(color) {
    const key = String(color);
    let pair = floodlightMatCache.get(key);
    if (!pair) {
      const bulbMat = new THREE.MeshStandardMaterial({
        color, emissive: color, emissiveIntensity: 0.08, roughness: 0.28, metalness: 0.05,
      });
      materials.push(bulbMat);
      let haloMat = null;
      if (typeof THREE.MeshBasicMaterial === 'function') {
        haloMat = new THREE.MeshBasicMaterial({
          color,
          transparent: true,
          opacity: 0.2,
          blending: THREE.AdditiveBlending !== undefined ? THREE.AdditiveBlending : 1,
          depthWrite: false,
        });
        materials.push(haloMat);
      }
      pair = { bulbMat, haloMat };
      floodlightMatCache.set(key, pair);
    }
    return pair;
  }

  function material(color, extra = {}) {
    const roughness = extra.roughness ?? 0.78;
    const metalness = extra.metalness ?? 0.12;
    const emissive = extra.emissive ?? 0;
    const emissiveIntensity = extra.emissiveIntensity ?? 0;
    const mapKey = extra.map ? 'concrete' : 'none';
    const key = `${color}|${roughness}|${metalness}|${emissive}|${emissiveIntensity}|${mapKey}`;
    let mat = materialCache.get(key);
    if (!mat) {
      mat = new THREE.MeshStandardMaterial({ color, roughness: 0.78, metalness: 0.12, ...extra });
      materialCache.set(key, mat);
      materials.push(mat);
    }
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

  /**
   * Physical simulation floodlight: reflector housing + emissive glass bulb + soft halo +
   * real GPU SpotLight (or PointLight fallback). Intensities are driven by nightFactor in update().
   */
  function addSimFloodlight(parent, {
    x = 0, y = 0, z = 0, aimX = 0, aimY = 0, aimZ = 0,
    color = 0xfff1d6, intensity = 520, distance = 150,
    castShadow = false, bulbRadius = 0.52,
  } = {}) {
    const housing = box(
      parent, bulbRadius * 2.6, bulbRadius * 1.4, bulbRadius * 1.8, COLORS.floodHousing,
      x, y, z, { roughness: 0.5, metalness: 0.55 },
    );
    if (housing) {
      housing.name = 'floodlight-housing';
      if (housing.rotation && Number.isFinite(aimX) && Number.isFinite(aimZ)) {
        housing.rotation.y = Math.atan2(aimX - x, aimZ - z);
      }
    }
    const { bulbMat, haloMat } = floodlightMaterials(color);
    let bulb = null;
    let halo = null;
    if (THREE.SphereGeometry) {
      bulb = new THREE.Mesh(new THREE.SphereGeometry(bulbRadius, 10, 8), bulbMat);
      bulb.name = 'floodlight-bulb';
      geometries.push(bulb.geometry);
      bulb.position.set(x, y + 0.04, z);
      bulb.castShadow = false;
      bulb.receiveShadow = false;
      parent.add(bulb);
      if (haloMat) {
        halo = new THREE.Mesh(new THREE.SphereGeometry(bulbRadius * 1.8, 10, 8), haloMat);
        halo.name = 'floodlight-halo';
        geometries.push(halo.geometry);
        halo.position.set(x, y + 0.04, z);
        halo.castShadow = false;
        halo.receiveShadow = false;
        parent.add(halo);
      }
    }

    let light = null;
    if (typeof THREE.SpotLight === 'function') {
      try {
        light = new THREE.SpotLight(color, 0, distance, 0.82, 0.55, 1.4);
        light.position.set(x, y + 0.05, z);
        if (light.target) {
          light.target.position.set(aimX, aimY, aimZ);
          parent.add(light.target);
        }
        parent.add(light);
      } catch {
        light = null;
      }
    }
    if (!light && typeof THREE.PointLight === 'function') {
      try {
        light = new THREE.PointLight(color, 0, distance, 1.4);
        light.position.set(x, y + 0.05, z);
        parent.add(light);
      } catch {
        light = null;
      }
    }

    const fixture = {
      light,
      baseIntensity: intensity,
      castShadow: Boolean(castShadow),
      bulbMat,
      haloMat,
      haloBaseOpacity: 0.2,
      bulb,
      halo,
      housing,
    };
    if (currentLights) currentLights.push(fixture);
    return fixture;
  }

  function applyEntryLights(entry, nightFactor, active, allowShadow = false) {
    let activeCount = 0;
    let shadowUsed = false;
    for (const fixture of entry.lights ?? []) {
      if (!fixture) continue;
      if (active) activeCount += 1;
      if (fixture.bulbMat) fixture.bulbMat.emissiveIntensity = 0.08 + 3.2 * nightFactor;
      if (fixture.haloMat) {
        fixture.haloMat.opacity = fixture.haloBaseOpacity * Math.min(1, 0.15 + nightFactor);
      }
      if (fixture.light) {
        fixture.light.intensity = active ? fixture.baseIntensity * nightFactor : 0;
        if ('castShadow' in fixture.light) {
          const shadowFixture = Boolean(
            allowShadow && active && shadowsEnabled && fixture.castShadow && nightFactor > 0.15 && !shadowUsed,
          );
          if (shadowFixture) shadowUsed = true;
          fixture.light.castShadow = shadowFixture;
        }
        if ('visible' in fixture.light) fixture.light.visible = active;
      }
    }
    return activeCount;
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

    // ---- 1:1 Open Steel Lattice Transporter-Erector (Strongback) ----
    const isMechazilla = site.padStyle === 'mechazilla'
      || site.parts?.includes('catchTower')
      || site.parts?.includes('catchArms');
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

    let chopstickArms = null;
    let qdArm = null;
    if (isMechazilla) {
      // ---- Mechazilla Pad: concrete-arch OLM, lattice catch tower, chopsticks & QD arm ----
      strongback.name = 'mechazilla-tower';
      strongback.position.set(-19, 0, 0);

      const olm = new THREE.Group();
      olm.name = 'orbital-launch-mount';
      for (const sx of [-1, 1]) {
        box(olm, 3.6, 15.5, 12.5, COLORS.pedestal, sx * 9.2, 7.75, 0, { roughness: 0.9, metalness: 0.06 });
        box(olm, 5.2, 3.4, 14, COLORS.steelDark, sx * 9.2, 1.7, 0, { roughness: 0.88, metalness: 0.08 });
      }
      box(olm, 6.2, 2.8, 12.5, COLORS.pedestal, 0, 15.8, 0, { roughness: 0.9, metalness: 0.06 });
      box(olm, 10.4, 0.4, 8.6, COLORS.trench, 0, 16.2, 0, { roughness: 0.95, metalness: 0.05 });
      box(olm, 11.4, 1.1, 9.4, COLORS.steelDark, 0, 16.4, 0, { roughness: 0.6, metalness: 0.45 });
      box(olm, 5.4, 5.6, 8.8, COLORS.pedestal, 14.4, 2.8, 0, { roughness: 0.92, metalness: 0.05 });
      const blastShield = disc(olm, 5.2, 0.34, COLORS.steelDark, 0, 16.85, 0, 40, { roughness: 0.52, metalness: 0.52 });
      blastShield.name = 'olm-blast-shield';
      group.add(olm);

      // 14-bay open lattice catch tower with base bunker, top crane penthouse & lightning rod.
      box(strongback, 13, 10, 13, COLORS.pedestal, 0, 5, 0, { roughness: 0.9, metalness: 0.06 });
      box(strongback, 9.8, 4.2, 9.8, COLORS.steelDark, 0, 12.1, 0, { roughness: 0.82, metalness: 0.12 });
      const towerHalf = 3.8;
      const towerBaseY = 15;
      const towerTopY = 93;
      const towerHeight = towerTopY - towerBaseY;
      for (const sx of [-1, 1]) {
        for (const sz of [-1, 1]) {
          box(strongback, 1.24, towerHeight, 1.24, COLORS.steel, sx * towerHalf, towerBaseY + towerHeight / 2, sz * towerHalf, steelMat);
        }
      }
      const towerLevels = 14;
      const levelHeight = towerHeight / towerLevels;
      for (let level = 0; level <= towerLevels; level += 1) {
        const y = towerBaseY + level * levelHeight;
        box(strongback, towerHalf * 2, 0.4, 0.4, COLORS.steel, 0, y, -towerHalf, steelMat);
        box(strongback, towerHalf * 2, 0.4, 0.4, COLORS.steel, 0, y, towerHalf, steelMat);
        box(strongback, 0.4, 0.4, towerHalf * 2, COLORS.steel, -towerHalf, y, 0, steelMat);
        box(strongback, 0.4, 0.4, towerHalf * 2, COLORS.steel, towerHalf, y, 0, steelMat);
      }
      for (let bayIndex = 0; bayIndex < towerLevels; bayIndex += 1) {
        const y0 = towerBaseY + bayIndex * levelHeight;
        const y1 = y0 + levelHeight;
        const flip = bayIndex % 2 === 0 ? 1 : -1;
        for (const sz of [-1, 1]) {
          brace(strongback, flip * towerHalf, y0, sz * towerHalf, -flip * towerHalf, y1, sz * towerHalf, 0.16, COLORS.steel, steelMat);
        }
        for (const sx of [-1, 1]) {
          brace(strongback, sx * towerHalf, y0, flip * towerHalf, sx * towerHalf, y1, -flip * towerHalf, 0.16, COLORS.steel, steelMat);
        }
      }
      box(strongback, 10.4, 6.2, 10.4, COLORS.steel, 0, towerTopY + 3.1, 0, steelMat);
      box(strongback, 12.2, 0.9, 11.2, COLORS.steelDark, 1.4, towerTopY + 6.8, 0, darkSteelMat);
      box(strongback, 0.26, 1.2, 4.6, COLORS.rocket, towerHalf + 0.12, towerTopY + 3.2, 0);
      pole(strongback, 0.2, 0.3, 18, COLORS.mast, 3.1, towerTopY + 15.2, 2.8, steelMat);
      if (THREE.SphereGeometry) {
        const topBeacon = mesh(new THREE.SphereGeometry(0.42, 8, 6), COLORS.beacon, { emissive: COLORS.beacon, emissiveIntensity: 1.4, roughness: 0.3 });
        topBeacon.position.set(3.1, towerTopY + 24.4, 2.8);
        strongback.add(topBeacon);
      }
      for (const y of [28, 49, 68, 84]) {
        box(strongback, 0.7, 0.34, 0.5, COLORS.rocket, towerHalf + 0.5, y, -towerHalf + 1.4);
      }

      // Skeletal carriage + twin tapered chopstick arms reaching over the OLM.
      const carriage = new THREE.Group();
      carriage.name = 'mechazilla-carriage';
      const carriageX = -19 + towerHalf + 1.1;
      const armY = 68;
      box(carriage, 9.6, 4.4, 10.8, COLORS.steelDark, carriageX - 2.6, armY, 0, darkSteelMat);
      box(carriage, 0.72, 10.6, 0.72, COLORS.steel, -19 + towerHalf + 0.3, armY, -towerHalf - 0.7, steelMat);
      box(carriage, 0.72, 10.6, 0.72, COLORS.steel, -19 + towerHalf + 0.3, armY, towerHalf + 0.7, steelMat);
      chopstickArms = new THREE.Group();
      chopstickArms.name = 'chopstick-arms';
      const hingeX = carriageX + 0.6;
      const tipX = 8.4;
      const armBays = 8;
      for (const side of [-1, 1]) {
        const zRoot = side * 5.3;
        const zTip = side * 4.4;
        const zAt = (t) => zRoot + (zTip - zRoot) * t;
        const hAt = (t) => 2.0 - 1.45 * t;
        for (let bay = 0; bay <= armBays; bay += 1) {
          const t = bay / armBays;
          const x = hingeX + (tipX - hingeX) * t;
          const zc = zAt(t);
          const hh = hAt(t);
          brace(carriage, x, armY - hh, zc, x, armY + hh, zc, 0.22, COLORS.steel, steelMat);
        }
        for (const hSign of [-1, 1]) {
          const zOffset = side * 0.55;
          brace(carriage, hingeX, armY + hSign * 2.0, zRoot + zOffset, tipX, armY + hSign * 0.55, zTip + zOffset, 0.28, COLORS.steel, steelMat);
        }
        for (let bay = 0; bay < armBays; bay += 1) {
          const t0 = bay / armBays;
          const t1 = (bay + 1) / armBays;
          const xa = hingeX + (tipX - hingeX) * t0;
          const xb = hingeX + (tipX - hingeX) * t1;
          const za = zAt(t0) + side * 0.55;
          const zb = zAt(t1) + side * 0.55;
          const ha = hAt(t0);
          const hb = hAt(t1);
          const flip = bay % 2 === 0 ? 1 : -1;
          brace(carriage, xa, armY + flip * ha, za, xb, armY - flip * hb, zb, 0.17, COLORS.steel, steelMat);
          brace(carriage, xa, armY - flip * ha, za, xb, armY + flip * hb, zb, 0.17, COLORS.steel, steelMat);
        }
        box(carriage, 13.4, 0.44, 0.52, COLORS.steelDark, 1.1, armY + 0.12, zAt(0.62), darkSteelMat);
      }
      carriage.add(chopstickArms);
      group.add(carriage);

      // Lower Ship Quick Disconnect umbilical arm.
      qdArm = new THREE.Group();
      qdArm.name = 'ship-qd-arm';
      brace(qdArm, -14.6, 42, 0, 4.2, 40.2, 0, 0.5, COLORS.steel, steelMat);
      box(qdArm, 1.8, 2.4, 2.2, COLORS.steelDark, 4.8, 40.0, 0, darkSteelMat);
      for (const sz of [-0.55, 0.55]) {
        const pipe = pole(qdArm, 0.16, 0.16, 18, COLORS.steel, -5.2, 41.2, sz, steelMat);
        pipe.rotation.z = Math.PI / 2;
      }
      group.add(qdArm);
    } else {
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
    }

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

    // Automatic night floodlights: 4 corner banks aimed at the launch mount / rocket.
    for (let k = 0; k < 4; k += 1) {
      const sx = k % 2 === 0 ? -1 : 1;
      const sz = k < 2 ? -1 : 1;
      addSimFloodlight(group, {
        x: sx * 28, y: 26, z: sz * 28,
        aimX: 0, aimY: isMechazilla ? 12 : 5, aimZ: 0,
        color: COLORS.floodColor, intensity: 520, distance: 150,
        castShadow: k < 2, bulbRadius: 0.52,
      });
    }

    group.userData = {
      siteId: site.id,
      siteType: site.type,
      headingRad: site.heading ?? 0,
      parts: {
        apron: group.children[0],
        pedestal: group.children[1],
        clamps,
        strongback,
        mechazilla: isMechazilla ? strongback : null,
        chopstickArms,
        qdArm,
        masts,
        tankFarm,
        showoff,
      },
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
        const index = floodlights.length;
        floodlights.push(pole(group, 0.35, 0.55, 14, COLORS.mast, sx * 40, 7, sz * 40));
        box(group, 1.6, 0.6, 0.8, COLORS.lzCross, sx * 40, 14.2, sz * 40);
        addSimFloodlight(group, {
          x: sx * 40, y: 14.35, z: sz * 40,
          aimX: 0, aimY: 0.5, aimZ: 0,
          color: COLORS.floodColor, intensity: 520, distance: 150,
          castShadow: index < 2, bulbRadius: 0.52,
        });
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
    const deckY = Number.isFinite(site.contactAltM) && site.contactAltM >= 0 ? site.contactAltM : 6.0;
    const deckSlab = 1.1;
    const lowerWidth = 32;
    const lowerHeight = Math.max(1.2, deckY - deckSlab);

    // Lower marine barge hull (32 × 91 m) + rust-red antifouling waterline band (1.2 m).
    const lowerHull = box(
      group, lowerWidth, lowerHeight, length, COLORS.hullDeep,
      0, lowerHeight / 2, 0, { roughness: 0.7, metalness: 0.38 },
    );
    const antifouling = box(
      group, lowerWidth + 0.6, 1.2, length + 0.6, COLORS.antifouling,
      0, 0.6, 0, { roughness: 0.86, metalness: 0.18 },
    );

    // Full 52 × 91 m cantilevered wing-wall deck slab; parts.hull keeps the s21 width/depth contract.
    const hull = box(
      group, width, deckSlab, length, COLORS.deck,
      0, deckY - deckSlab / 2, 0, { roughness: 0.74, metalness: 0.34 },
    );
    hull.name = 'asds-deck-hull';

    // White/light-grey outer wing-wall fascia + 12 angled support gusset ribs per side.
    const wingRibs = [];
    for (const sx of [-1, 1]) {
      box(
        group, 0.55, 1.55, length - 0.6, COLORS.wingWhite,
        sx * (width / 2 - 0.28), deckY - 0.68, 0, { roughness: 0.6, metalness: 0.22 },
      );
      for (let i = 0; i < 12; i += 1) {
        const z = -40.5 + (81 * i) / 11;
        wingRibs.push(brace(
          group,
          sx * (lowerWidth / 2 + 0.1), deckY - 2.35, z,
          sx * (width / 2 - 0.7), deckY - deckSlab - 0.05, z,
          0.34, COLORS.steelDark, { roughness: 0.52, metalness: 0.55 },
        ));
      }
    }

    // Yellow/black perimeter edge markings.
    const hazardStrips = [];
    hazardStrips.push(box(group, 1.2, 0.2, length, COLORS.hazard, -width / 2 + 0.6, deckY + 0.1, 0));
    hazardStrips.push(box(group, 1.2, 0.2, length, COLORS.hazard, width / 2 - 0.6, deckY + 0.1, 0));
    hazardStrips.push(box(group, width, 0.2, 1.2, COLORS.hazard, 0, deckY + 0.1, -length / 2 + 0.6));
    hazardStrips.push(box(group, width, 0.2, 1.2, COLORS.hazard, 0, deckY + 0.1, length / 2 - 0.6));

    // Bold SpaceX white landing target ring + stylized X.
    const targetRing = disc(group, 16, 0.12, COLORS.deckRing, 0, deckY + 0.18, 0);
    disc(group, 13.5, 0.1, COLORS.hull, 0, deckY + 0.22, 0);
    const cross = targetCross(group, 20, 2.2, COLORS.deckCross, deckY + 0.28);

    // Full-width 38 m × 4.8 m steel blast walls at BOTH bow (z = -31) and stern (z = +31)
    // with 6 angled rear bracing struts each.
    const blastShield = box(
      group, 38, 4.8, 1.0, COLORS.steelDark,
      0, deckY + 2.4, 31, { roughness: 0.55, metalness: 0.5 },
    );
    box(group, 38, 4.8, 1.0, COLORS.steelDark, 0, deckY + 2.4, -31, { roughness: 0.55, metalness: 0.5 });
    for (const sz of [-1, 1]) {
      for (let i = 0; i < 6; i += 1) {
        const x = -15 + i * 6;
        brace(
          group, x, deckY + 4.4, sz * 31,
          x, deckY + 0.2, sz * 34.2, 0.34, COLORS.steelDark,
          { roughness: 0.52, metalness: 0.55 },
        );
      }
    }

    // Aft equipment deck (z = +33..+44): Octagrabber blast garage + parked robot.
    const garage = new THREE.Group();
    garage.name = 'octagrabber-blast-garage';
    garage.position.set(0, deckY, 39.0);
    box(garage, 7.4, 3.2, 5.2, COLORS.steelDark, 0, 1.6, 0, { roughness: 0.62, metalness: 0.42 });
    box(garage, 6.8, 0.5, 4.8, COLORS.steel, 0, 3.35, 0, { roughness: 0.5, metalness: 0.45 });
    box(garage, 4.6, 2.2, 0.18, COLORS.trench, 0, 1.3, 2.62);
    box(garage, 7.5, 0.3, 0.35, COLORS.hazard, 0, 3.02, 2.62);
    group.add(garage);

    const octagrabber = new THREE.Group();
    octagrabber.name = 'octagrabber-robot';
    octagrabber.position.set(0, deckY, 34.2);
    disc(octagrabber, 2.3, 1.1, COLORS.steelDark, 0, 0.55, 0, 8);
    disc(octagrabber, 1.2, 0.35, COLORS.hazard, 0, 1.28, 0, 8);
    for (let k = 0; k < 4; k += 1) {
      const a = Math.PI / 4 + (Math.PI / 2) * k;
      const arm = box(octagrabber, 1.9, 0.28, 0.42, COLORS.steelDark, Math.cos(a) * 2.6, 0.45, Math.sin(a) * 2.6);
      arm.rotation.y = -a;
    }
    group.add(octagrabber);

    // White/light-grey generator & hydraulic shipping containers: 2 aft + 2 bow = 4.
    const containers = [];
    for (const sx of [-1, 1]) {
      containers.push(box(
        group, 8, 2.8, 4.4, COLORS.container,
        sx * 15.5, deckY + 1.4, 38.6, { roughness: 0.66, metalness: 0.22 },
      ));
      containers.push(box(
        group, 8, 2.8, 3.8, COLORS.container,
        sx * 15.5, deckY + 1.4, -38.6, { roughness: 0.66, metalness: 0.22 },
      ));
    }

    // Bow equipment deck: coiled hydraulic winch/reel housing + compact davit crane.
    const winch = new THREE.Group();
    winch.name = 'hydraulic-winch-housing';
    winch.position.set(0, deckY, -38.6);
    box(winch, 7.2, 1.4, 4.2, COLORS.steelDark, 0, 0.7, 0, { roughness: 0.6, metalness: 0.42 });
    const reel = pole(winch, 1.7, 1.7, 3.4, COLORS.steel, 0, 2.4, 0, { roughness: 0.45, metalness: 0.5 });
    reel.rotation.z = Math.PI / 2;
    group.add(winch);

    const davit = new THREE.Group();
    davit.name = 'deck-davit-crane';
    davit.position.set(20.5, deckY, -41.0);
    pole(davit, 0.32, 0.42, 5.2, COLORS.steel, 0, 2.6, 0);
    brace(davit, 0, 4.8, 0, -5.6, 6.2, 1.2, 0.3, COLORS.steel);
    pole(davit, 0.06, 0.06, 2.6, COLORS.steelDark, -5.2, 4.9, 1.1);
    group.add(davit);

    // 2 white spherical Starlink/satcom radomes on pedestals + radar/telemetry mast.
    const radomes = [];
    for (const sx of [-1, 1]) {
      const radome = new THREE.Group();
      radome.name = 'satcom-radome';
      radome.position.set(sx * 21.0, deckY, 37.4);
      pole(radome, 0.55, 0.75, 2.4, COLORS.wingWhite, 0, 1.2, 0);
      if (THREE.SphereGeometry) {
        const sphereMesh = mesh(new THREE.SphereGeometry(1.55, 12, 8), COLORS.wingWhite, { roughness: 0.42, metalness: 0.12 });
        sphereMesh.position.set(0, 3.9, 0);
        radome.add(sphereMesh);
      }
      group.add(radome);
      radomes.push(radome);
    }
    const radarMast = new THREE.Group();
    radarMast.name = 'radar-telemetry-mast';
    radarMast.position.set(8.4, deckY, 41.4);
    pole(radarMast, 0.16, 0.24, 6.2, COLORS.steel, 0, 3.1, 0);
    box(radarMast, 2.4, 0.22, 0.22, COLORS.steelDark, 0, 6.1, 0);
    if (THREE.SphereGeometry) {
      const beacon = mesh(new THREE.SphereGeometry(0.3, 8, 6), COLORS.beacon, { emissive: COLORS.beacon, emissiveIntensity: 1.4, roughness: 0.3 });
      beacon.position.set(0, 6.5, 0);
      radarMast.add(beacon);
    }
    group.add(radarMast);

    // 4 iconic corner Thrustmaster azimuth thruster pods on cantilevered outrigger sponsons.
    const thrusters = [];
    for (const sx of [-1, 1]) {
      for (const sz of [-1, 1]) {
        const pod = new THREE.Group();
        pod.name = 'azimuth-thruster';
        pod.position.set(sx * 25.5, 0, sz * 41.5);
        box(pod, 4.8, 1.0, 6.4, COLORS.hull, 0, deckY - 0.55, 0, { roughness: 0.68, metalness: 0.42 });
        box(pod, 3.8, 2.4, 4.6, COLORS.hazard, 0, deckY + 1.2, 0, { roughness: 0.62, metalness: 0.25 });
        box(pod, 3.2, 0.35, 4.0, COLORS.steelDark, 0, deckY + 2.45, 0, { roughness: 0.52, metalness: 0.55 });
        const shaftBottom = -2.6;
        pole(pod, 0.55, 0.55, deckY - shaftBottom, COLORS.steelDark, 0, (deckY + shaftBottom) / 2, 0, { roughness: 0.52, metalness: 0.55 });
        disc(pod, 2.0, 2.3, COLORS.steelDark, 0, shaftBottom, 0, 18, { roughness: 0.52, metalness: 0.55 });
        disc(pod, 1.75, 0.28, COLORS.steel, 0, shaftBottom + 1.1, 0, 18, { roughness: 0.5, metalness: 0.5 });
        group.add(pod);
        thrusters.push(pod);
      }
    }

    // 4 corner deck floodlight masts (x = ±23.8, z = ±29.5) aimed inward at the central landing X.
    const floodlightMasts = [];
    const lightCorners = [[-23.8, -29.5], [23.8, -29.5], [-23.8, 29.5], [23.8, 29.5]];
    for (let k = 0; k < lightCorners.length; k += 1) {
      const [lx, lz] = lightCorners[k];
      pole(group, 0.2, 0.32, 8.4, COLORS.mast, lx, deckY + 4.2, lz);
      box(group, 0.6, 0.3, 0.6, COLORS.steelDark, lx, deckY + 8.35, lz);
      addSimFloodlight(group, {
        x: lx, y: deckY + 8.5, z: lz,
        aimX: 0, aimY: deckY, aimZ: 0,
        color: COLORS.floodColor, intensity: 520, distance: 150,
        castShadow: k < 2, bulbRadius: 0.52,
      });
      floodlightMasts.push({ x: lx, z: lz });
    }

    group.userData = {
      siteId: site.id,
      siteType: site.type,
      headingRad: site.heading ?? 0,
      deckLengthM: length,
      deckWidthM: width,
      contactAltM: deckY,
      parts: {
        hull, lowerHull, antifouling, wingRibs, hazardStrips, targetRing, cross,
        containers, blastShield, garage, octagrabber, winch, davit, radomes,
        radarMast, thrusters, floodlightMasts,
      },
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
    currentLights = [];
    let built = null;
    try {
      built = builder(site);
    } finally {
      const lights = currentLights;
      currentLights = null;
      if (built) {
        rootGroup.add(built.group);
        entries.push({ site, group: built.group, showoffGroup: built.showoffGroup, lights });
      }
    }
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

  function update(sim, focusBody, origin, env = {}) {
    const dayFactor = Number.isFinite(env?.dayFactor) ? env.dayFactor : 1;
    const nightFactor = Math.max(0, Math.min(1, (0.45 - dayFactor) / 0.35));
    if (disposed) {
      return {
        visible: false, activeSites: 0, showoffVehicles: Boolean(opts.showoffVehicles),
        nightFactor, activeLights: 0,
      };
    }
    if (!origin || typeof origin.eciToRenderPos !== 'function') {
      throw new TypeError('scenery.update: an origin with eciToRenderPos() is required');
    }
    const altitude = focusBody ? measureBody(sim, focusBody).altitudeM : Infinity;
    culled = !(opts.enabled && altitude < opts.cullAltitudeM);
    applyVisibility();
    if (culled) {
      for (const entry of entries) applyEntryLights(entry, nightFactor, false);
      return {
        visible: false, activeSites: 0, showoffVehicles: Boolean(opts.showoffVehicles),
        nightFactor, activeLights: 0,
      };
    }

    const tick = sim?.state?.tick ?? 0;
    const theta = earthRotationAngle(tick, sim?.state?.theta0 ?? 0);
    let activeSites = 0;
    let activeLights = 0;
    const litEntries = [];
    let nearestNightEntry = null;
    let nearestNightDist = Infinity;
    for (const entry of entries) {
      if (!entry.group.visible) continue;
      siteEciPosition(_siteEci, entry.site.frame, theta);
      origin.eciToRenderPos(_siteRender, _siteEci);
      entry.group.position.set(_siteRender[0], _siteRender[1], _siteRender[2]);
      orientGroup(entry.group, entry.site, theta, origin);
      const dist = Math.hypot(_siteRender[0], _siteRender[1], _siteRender[2]);
      const lightsActive = nightFactor > 0.02 && dist < 12000;
      if (lightsActive && dist < nearestNightDist) {
        nearestNightDist = dist;
        nearestNightEntry = entry;
      }
      litEntries.push({ entry, lightsActive });
      activeSites += 1;
    }
    for (const { entry, lightsActive } of litEntries) {
      activeLights += applyEntryLights(entry, nightFactor, lightsActive, entry === nearestNightEntry);
    }
    return {
      visible: true, activeSites, showoffVehicles: Boolean(opts.showoffVehicles),
      nightFactor, activeLights,
    };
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
    shadowsEnabled = shadows;
    rootGroup.traverse?.((node) => {
      if (node && node.isMesh) {
        const transparent = Boolean(node.material && (node.material.transparent || node.material.depthWrite === false));
        node.castShadow = shadows && !transparent;
        node.receiveShadow = shadows && !transparent;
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
    materialCache.clear();
    floodlightMatCache.clear();
    entries.length = 0;
  }

  applyVisibility();

  return {
    rootGroup,
    group: rootGroup,
    update,
    setOptions,
    getOptions,
    setQuality,
    getSiteGroup,
    listSiteIds,
    dispose,
  };
}
