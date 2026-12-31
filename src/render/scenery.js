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
import { GROUND_ASSET_BUILDERS } from './models/ground-assets.js';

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
    const sideKey = extra.side ?? '';
    const transparentKey = extra.transparent ? 1 : 0;
    const opacityKey = extra.opacity ?? 1;
    const depthKey = extra.depthWrite === false ? 0 : 1;
    const key = `${color}|${roughness}|${metalness}|${emissive}|${emissiveIntensity}|${mapKey}|${transparentKey}|${opacityKey}|${sideKey}|${depthKey}`;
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
        light = new THREE.SpotLight(color, 0, distance, 1.05, 0.72, 1.4);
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
      haloBaseOpacity: 0.1,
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
      if (fixture.bulbMat) fixture.bulbMat.emissiveIntensity = 0.08 + 3.05 * nightFactor;
      if (fixture.haloMat) {
        fixture.haloMat.opacity = fixture.haloBaseOpacity * Math.min(1, 0.15 + nightFactor);
      }
      if (fixture.light) {
        fixture.light.intensity = active ? fixture.baseIntensity * 0.11 * nightFactor : 0;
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

  function assetContext(site, extra = {}) {
    return {
      THREE,
      material,
      trackGeo: (geometry) => {
        if (geometry) geometries.push(geometry);
        return geometry;
      },
      addFloodlight: (parent, options) => addSimFloodlight(parent, options),
      concreteTex,
      mountTopY: 0,
      includeStudioOcean: false,
      includeRadarRing: false,
      ...extra,
    };
  }

  function resolvePadStyle(site) {
    if (site.padStyle) return site.padStyle;
    const parts = Array.isArray(site.parts) ? site.parts : [];
    if (parts.includes('catchArms') || parts.includes('catchTower')) return 'mechazilla';
    if (parts.includes('fssTower')) return 'heavy-strongback';
    return 'strongback';
  }

  function addShowoffVehicle(parent, visible) {
    const showoff = new THREE.Group();
    showoff.name = 'showoff-vehicle';
    showoff.position.set(45, 0, 0);
    showoff.visible = Boolean(visible);
    box(showoff, 7, 1, 7, COLORS.displayStand, 0, 0.5, 0);
    const fuselage = pole(showoff, 1.83, 1.83, 42, COLORS.rocket, 0, 22, 0);
    pole(showoff, 1.88, 1.88, 5, COLORS.rocketDark, 0, 28, 0);
    const nose = pole(showoff, 0.35, 2.5, 8, COLORS.rocket, 0, 47, 0);
    nose.rotation.x = 0;
    fuselage.name = 'showoff-fuselage';
    parent.add(showoff);
    return showoff;
  }

  // The pad sits at site altitude while the distant Earth surface is at 0 m: close the gap with a
  // battered earth-and-concrete skirt from the apron rim down to below that surface.
  function addPadSkirt(parent, site, padStyle) {
    const topY = -0.43; // underside of the apron rim
    const bottomY = -(Math.max(site.frame?.alt ?? 0, 0) + 3);
    const height = topY - bottomY;
    const radius = padStyle === 'heavy-strongback' ? 48.4 : 42.4;
    const geometry = new THREE.CylinderGeometry(radius, radius + height, height, 64, 1, true);
    const skirt = mesh(geometry, 0x4e545c);
    skirt.name = 'pad-skirt';
    skirt.position.set(0, topY - height / 2, 0);
    parent.add(skirt);
    return skirt;
  }

  function buildLaunchPad(site) {
    const padStyle = resolvePadStyle(site);
    const ctx = assetContext(site);
    let built;
    if (padStyle === 'mechazilla') built = GROUND_ASSET_BUILDERS.mechazilla(site, ctx);
    else if (padStyle === 'heavy-strongback') built = GROUND_ASSET_BUILDERS['heavy-strongback'](site, ctx);
    else built = GROUND_ASSET_BUILDERS.strongback(site, ctx);

    const group = new THREE.Group();
    group.name = `site:${site.id}`;
    if (padStyle === 'heavy-strongback') {
      // Canonical heavy pad local frame: cores along X, strongback at -Z, trench +Z, FSS +X.
      // Rotate -90 deg inside the site-oriented group so heading 90 aligns the 3 cores East-West,
      // strongback South (-N), flame trench North (+N) and the LC-39A FSS West (-E).
      const alignment = new THREE.Group();
      alignment.name = 'heavy-pad-alignment';
      alignment.rotation.y = -Math.PI / 2;
      alignment.add(built.group);
      group.add(alignment);
    } else {
      group.add(built.group);
    }

    const skirt = addPadSkirt(group, site, padStyle);
    const showoff = addShowoffVehicle(group, opts.showoffVehicles);
    const builderParts = built.group.userData?.parts ?? {};
    const parts = {
      apron: null,
      pedestal: null,
      clamps: [],
      strongback: null,
      fssTower: null,
      mechazilla: null,
      chopstickArms: null,
      qdArm: null,
      masts: [],
      tankFarm: null,
      ...builderParts,
      skirt,
      showoff,
    };
    group.userData = {
      siteId: site.id,
      siteType: site.type,
      padStyle,
      headingRad: site.heading ?? 0,
      parts,
      showoffGroup: showoff,
    };
    return { group, showoffGroup: showoff };
  }

  function buildLandingZone(site) {
    const built = GROUND_ASSET_BUILDERS.landingZone(site, assetContext(site));
    const group = built.group;
    group.name = `site:${site.id}`;
    group.userData = {
      siteId: site.id,
      siteType: site.type,
      headingRad: site.heading ?? 0,
      parts: built.group.userData?.parts ?? {},
    };
    return { group, showoffGroup: null };
  }

  function buildDroneship(site) {
    const built = GROUND_ASSET_BUILDERS.droneship(site, assetContext(site));
    const group = built.group;
    const parts = built.group.userData?.parts ?? {};
    const length = parts.hull?.geometry?.parameters?.depth ?? 91;
    const width = parts.hull?.geometry?.parameters?.width ?? 52;
    const deckY = Number.isFinite(site.contactAltM) ? site.contactAltM : 6.0;
    group.name = `site:${site.id}`;
    group.userData = {
      siteId: site.id,
      siteType: site.type,
      headingRad: site.heading ?? 0,
      deckLengthM: length,
      deckWidthM: width,
      contactAltM: deckY,
      parts,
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
