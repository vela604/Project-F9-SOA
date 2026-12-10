/**
 * S21 Base Scenery — data-driven launch pads, landing zones and droneships.
 *
 * Everything is built from `data/sites.json` through `createSitesRegistry()`: there is no
 * hardcoded site id or site count. Each site gets one local group whose origin is the site and
 * whose orientation follows the site frame (local X = East, Y = Up, Z = -North) plus the optional
 * site heading. The group is placed through the floating origin every frame, exactly like the S16
 * Earth/ground patch, so precision holds from the pad to orbit.
 *
 * Three.js is injected exactly once (`createSceneryManager({ THREE, ... })`); this module has no
 * top-level `'three'` import and never writes `sim.state`. Above `cullAltitudeM` the whole root
 * group is hidden to keep the frame budget on orbit views.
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

/** Frozen default toggles (exported so the S21 governance test can pin them). */
export const SCENERY_DEFAULT_OPTIONS = DEFAULT_OPTIONS;

const COLORS = Object.freeze({
  apron: 0x434952,
  pedestal: 0x2c313a,
  trench: 0x171b21,
  steel: 0x5b636e,
  strongbackTip: 0x8a939f,
  mast: 0x7d8590,
  tank: 0xdde3ea,
  lzPad: 0x484e57,
  lzRing: 0xd9dee5,
  lzCross: 0xf1f3f5,
  hull: 0x1d232b,
  hazard: 0xf59f00,
  deckRing: 0xe9ecef,
  deckCross: 0xf8f9fa,
  container: 0x343a40,
  rocket: 0xe9ecef,
  rocketDark: 0x2b313a,
  displayStand: 0x3b424c,
});

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/**
 * @param {object} options
 * @param {object} options.THREE           injected Three.js namespace
 * @param {object|null} options.scene      Three.js scene to attach the root group to
 * @param {object|null} options.sites      `createSitesRegistry()` result
 * @param {object} [options.options]       feature toggles (see DEFAULT_OPTIONS)
 */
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

  /* ── geometry helpers ─────────────────────────────────────────────── */

  function material(color, extra = {}) {
    const mat = new THREE.MeshStandardMaterial({ color, roughness: 0.85, metalness: 0.08, ...extra });
    materials.push(mat);
    return mat;
  }

  function mesh(geometry, color, extra) {
    geometries.push(geometry);
    return new THREE.Mesh(geometry, material(color, extra));
  }

  function box(parent, width, height, depth, color, x = 0, y = 0, z = 0) {
    const node = mesh(new THREE.BoxGeometry(width, height, depth), color);
    node.position.set(x, y, z);
    parent.add(node);
    return node;
  }

  function disc(parent, radius, thickness, color, x = 0, y = 0, z = 0, segments = 40) {
    const node = mesh(new THREE.CylinderGeometry(radius, radius, thickness, segments), color);
    node.position.set(x, y, z);
    parent.add(node);
    return node;
  }

  function pole(parent, radiusTop, radiusBottom, height, color, x = 0, y = 0, z = 0) {
    const node = mesh(new THREE.CylinderGeometry(radiusTop, radiusBottom, height, 10), color);
    node.position.set(x, y, z);
    parent.add(node);
    return node;
  }

  /** Two crossed painted bars forming the landing `X`. */
  function targetCross(parent, lengthM, barWidthM, color, y) {
    const bars = [];
    for (const angle of [Math.PI / 4, -Math.PI / 4]) {
      const bar = box(parent, lengthM, 0.08, barWidthM, color, 0, y, 0);
      bar.rotation.y = angle;
      bars.push(bar);
    }
    return bars;
  }

  /* ── site builders (data-driven by site.type) ─────────────────────── */

  function buildLaunchPad(site) {
    const group = new THREE.Group();
    group.name = `site:${site.id}`;

    // Apron top flush with y = 0 so the 1:1 vehicle's aft plane rests on the mount surface.
    disc(group, 38, 0.6, COLORS.apron, 0, -0.3, 0);
    // Launch mount pedestal spans y = -5..0 (top flush at y = 0), with a sunken dark flame trench.
    box(group, 14, 5, 14, COLORS.pedestal, 0, -2.5, 0);
    box(group, 8, 0.5, 20, COLORS.trench, 0, -0.25, 14);

    // Four metallic hold-down clamp arms around the pad centre (r = 2.1 m).
    const clamps = [];
    for (let k = 0; k < 4; k += 1) {
      const angle = Math.PI / 4 + (Math.PI / 2) * k;
      const clamp = box(
        group, 0.55, 0.7, 1.15, COLORS.strongbackTip,
        Math.cos(angle) * 2.1, 0.35, Math.sin(angle) * 2.1,
      );
      clamp.rotation.y = -angle;
      clamp.name = 'hold-down-clamp';
      clamps.push(clamp);
    }

    const strongback = new THREE.Group();
    strongback.name = 'strongback';
    strongback.position.set(0, 0, 7.5);
    group.add(strongback);
    box(strongback, 4.2, 66, 3.6, COLORS.steel, 0, 33, 0);
    box(strongback, 4.2, 2, 3.6, COLORS.steel, 0, 67, 0);
    box(strongback, 0.6, 60, 0.6, COLORS.trench, 2.2, 32, 2);
    box(strongback, 0.6, 60, 0.6, COLORS.trench, -2.2, 32, 2);

    const masts = [];
    for (const sx of [-1, 1]) {
      for (const sz of [-1, 1]) {
        masts.push(pole(group, 0.35, 0.85, 78, COLORS.mast, sx * 30, 39, sz * 30));
      }
    }

    const tankFarm = new THREE.Group();
    tankFarm.name = 'tank-farm';
    tankFarm.position.set(-55, 0, 0);
    group.add(tankFarm);
    const lox = pole(tankFarm, 3.2, 3.2, 18, COLORS.tank, 0, 3.2, 0);
    lox.rotation.z = Math.PI / 2;
    const rp1 = pole(tankFarm, 3.2, 3.2, 18, COLORS.tank, 0, 3.2, 12);
    rp1.rotation.z = Math.PI / 2;
    disc(tankFarm, 3.4, 6.2, COLORS.tank, 0, 3.2, -14, 20);

    const showoff = new THREE.Group();
    showoff.name = 'showoff-vehicle';
    showoff.position.set(45, 0, 0);
    showoff.visible = Boolean(opts.showoffVehicles);
    group.add(showoff);
    box(showoff, 7, 1, 7, COLORS.displayStand, 0, 0.5, 0);
    const fuselage = pole(showoff, 1.83, 1.83, 42, COLORS.rocket, 0, 22, 0);
    pole(showoff, 2.1, 2.1, 4, COLORS.rocketDark, 0, 21, 0);
    const nose = pole(showoff, 0.35, 1.83, 7, COLORS.rocket, 0, 46.5, 0);
    nose.rotation.x = 0;
    for (const sx of [-1, 0, 1]) {
      box(showoff, 0.9, 0.9, 2.4, COLORS.rocketDark, sx * 1.6, 0.9, 2.6);
    }
    // Keep a reference so the static mesh cannot be dead-code-eliminated by a future refactor.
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

    disc(group, 45, 0.5, COLORS.lzPad, 0, 0.25, 0);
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
    box(group, width, hullDepth, length, COLORS.hull, 0, hullDepth / 2, 0);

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

  /* ── placement and visibility ─────────────────────────────────────── */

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
    // Rotate the ENU basis by the heading (clockwise from North): E' = cos h E - sin h N,
    // N' = sin h E + cos h N, U' = U. Local Three.js axes are (East', Up', -North').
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

  /**
   * Place every site group from the current tick and hide the ground scenery above the cull
   * altitude. Read-only with respect to `sim.state`.
   * @returns {{visible:boolean, activeSites:number, showoffVehicles:boolean}}
   */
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
