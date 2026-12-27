/**
 * ZADS-6C / ZADS-6D live integration controller.
 *
 * Owns the per-body cluster plume proxies (`createPlumeCluster`) and the shared ground exhaust /
 * deluge steam layer (`createGroundFx`) and keeps them aligned with the simulation bodies. The
 * controller is read-only with respect to `sim.state`; THREE is injected by `scene.js`.
 */

import { SIM_HZ } from '../config/constants.js';
import {
  earthRotationAngle,
  siteToEci,
  eciToEcef,
  ecefToGeodetic,
  geodeticToEcef,
  ecefToEci,
  eciToSite,
} from '../frames/frames.js';
import { rootPositionEci } from '../sim/state.js';
import { addRenderInterp } from './interp.js';
import { pressureAt } from '../world/atmosphere-us76.js';
import { createPlumeCluster, CLUSTER_RING_LAYOUTS } from './plume-cluster.js';
import { createGroundFx } from './ground-fx.js';
import { ENGINE_PLUME_PRESETS, CINEMATIC_FX_TIERS } from './plume-physics.js';

const SITE_SURFACE_KIND = Object.freeze({
  launchPad: 'pad',
  landingZone: 'lz',
  droneship: 'droneship',
});
const SITE_MAX_DISTANCE_M = 5000;
const LOW_ALTITUDE_MAX_M = 400;
const DELUGE_MAX_HEIGHT_M = 120;
const TRANSMITTANCE_MIN = 0.05;
const DEFAULT_CAMERA_FAR_M = 5e8;
const DEFAULT_EXPOSURE = 1;
const DEFAULT_DT_S = 1 / 60;
const DEFAULT_EXIT_DIAMETER_M = 0.92;
const MAX_RCS_PUFFS = 16;
const ZERO3 = Object.freeze([0, 0, 0]);
const UP_Y = Object.freeze([0, 1, 0]);
const FALLBACK_HEIGHT_M = 1e9;

const clamp = (x, a, b) => (x < a ? a : x > b ? b : x);
const isNumber = (x) => typeof x === 'number' && Number.isFinite(x);

function attachTo(object, parent) {
  if (!object || !parent) return;
  if (object.parent === parent) return;
  object.parent?.remove?.(object);
  parent.add?.(object);
}

function detach(object) {
  if (!object) return;
  object.parent?.remove?.(object);
}

function setObjectTransform(object, position, quaternion) {
  if (!object) return;
  object.position?.set?.(position[0], position[1], position[2]);
  if (object.quaternion?.set) {
    object.quaternion.set(quaternion[0], quaternion[1], quaternion[2], quaternion[3]);
  }
}

function rotateByRenderQuat(out, q, vx, vy, vz) {
  const qx = q[0], qy = q[1], qz = q[2], qw = q[3];
  const tx = 2 * (qy * vz - qz * vy);
  const ty = 2 * (qz * vx - qx * vz);
  const tz = 2 * (qx * vy - qy * vx);
  out[0] = vx + qw * tx + (qy * tz - qz * ty);
  out[1] = vy + qw * ty + (qz * tx - qx * tz);
  out[2] = vz + qw * tz + (qx * ty - qy * tx);
  return out;
}

function collectGroundSites(registry) {
  if (!registry) return [];
  if (Array.isArray(registry.sites)) {
    return registry.sites.filter((site) => SITE_SURFACE_KIND[site?.type]);
  }
  const out = [];
  if (typeof registry.byType === 'function') {
    for (const type of Object.keys(SITE_SURFACE_KIND)) {
      try {
        const list = registry.byType(type);
        if (Array.isArray(list)) out.push(...list);
      } catch {
        // Registry subset in a minimal test harness: skip unavailable types.
      }
    }
  }
  return out;
}

function readAtmoTransmittance(atmoUniforms, out) {
  const value = atmoUniforms?.uSunT?.value;
  let r = 1;
  let g = 1;
  let b = 1;
  if (value) {
    const vr = value.x ?? value.r ?? value[0];
    const vg = value.y ?? value.g ?? value[1];
    const vb = value.z ?? value.b ?? value[2];
    if (isNumber(vr) && isNumber(vg) && isNumber(vb)) {
      r = vr;
      g = vg;
      b = vb;
    }
  }
  out[0] = clamp(r, TRANSMITTANCE_MIN, 1);
  out[1] = clamp(g, TRANSMITTANCE_MIN, 1);
  out[2] = clamp(b, TRANSMITTANCE_MIN, 1);
  return out;
}

function applyBellEmissive(mat, r, g, b) {
  if (!mat) return;
  const emissive = mat.emissive;
  if (!emissive) return;
  if (typeof emissive.setRGB === 'function') emissive.setRGB(r, g, b);
  else if (typeof emissive === 'object') {
    emissive.r = r;
    emissive.g = g;
    emissive.b = b;
  }
}

function engineNodePosition(engine) {
  const p = engine?.pivot?.parent?.position ?? engine?.pivot?.position;
  return {
    x: isNumber(p?.x) ? p.x : 0,
    y: isNumber(p?.y) ? p.y : 0,
    z: isNumber(p?.z) ? p.z : 0,
  };
}

function nozzleSlotsFor(layoutKey) {
  const rings = CLUSTER_RING_LAYOUTS[layoutKey] ?? [];
  const slots = [];
  for (const ring of rings) {
    for (let k = 0; k < ring.count; k += 1) {
      const angle = (ring.phase ?? 0) + (2 * Math.PI * k) / ring.count;
      // Cluster local nozzle is (0, r cos a, r sin a); after rotation.y = +PI/2 the body-plane
      // coordinates are (X, Y) = (r sin a, r cos a).
      slots.push({
        x: ring.radius * Math.sin(angle),
        y: ring.radius * Math.cos(angle),
      });
    }
  }
  return slots;
}

function mapSlotsToEngines(layoutKey, candidates) {
  const nozzles = nozzleSlotsFor(layoutKey);
  const used = new Set();
  const slotPartIds = new Array(nozzles.length).fill(null);
  for (let i = 0; i < nozzles.length; i += 1) {
    let bestIndex = -1;
    let bestDistance = Infinity;
    for (let j = 0; j < candidates.length; j += 1) {
      if (used.has(j)) continue;
      const p = engineNodePosition(candidates[j].engine);
      const dx = p.x - nozzles[i].x;
      const dy = p.y - nozzles[i].y;
      const d2 = dx * dx + dy * dy;
      if (d2 < bestDistance) {
        bestDistance = d2;
        bestIndex = j;
      }
    }
    if (bestIndex >= 0) {
      used.add(bestIndex);
      slotPartIds[i] = candidates[bestIndex].partId;
    }
  }
  const selected = candidates.filter((_, index) => used.has(index));
  return { nozzles, slotPartIds, selected };
}

function selectPresetAndLayout(body, rig, engineIdFor) {
  const entries = [];
  for (const [partId, engine] of rig.engines) {
    entries.push({ partId, engine, engineDefId: String(engineIdFor(partId) ?? '') });
  }
  if (entries.length === 0) return null;
  const isVacuum = (entry) => Boolean(entry.engine?.isVacuum) || /vacuum/i.test(entry.engineDefId);
  const raptors = entries.filter((entry) => /raptor/i.test(entry.engineDefId));
  if (raptors.length > 0) {
    return { presetKey: 'raptor', layoutKey: 'superheavy', candidates: raptors };
  }
  const rootId = String(body?.assembly?.root?.id ?? '');
  const isUpper = body?.role === 'upper'
    || rootId === 's2-skirt'
    || rootId.endsWith('-s2-skirt');
  const vacuum = entries.filter(isVacuum);
  const nonVacuum = entries.filter((entry) => !isVacuum(entry));
  if (isUpper || (vacuum.length > 0 && vacuum.length === entries.length && entries.length <= 2)) {
    return { presetKey: 'mvac', layoutKey: 'f9s2', candidates: vacuum.length > 0 ? vacuum : entries };
  }
  return { presetKey: 'merlin1d', layoutKey: 'f9s1', candidates: nonVacuum.length > 0 ? nonVacuum : entries };
}

/**
 * @param {object} options
 * @param {object} options.THREE
 * @param {object} options.scene      main scene (vehicles + sky + RCS puffs + ground fire light)
 * @param {object} options.fxScene    dedicated depth-sampling FX scene
 * @param {string} [options.tier='medium']
 * @param {object|null} [options.sites]
 * @param {object|null} [options.atmoUniforms]
 * @param {boolean} [options.layerVisible=true]
 */
export function createVolumetricFx({
  THREE,
  scene,
  fxScene,
  tier = 'medium',
  sites = null,
  atmoUniforms = null,
  layerVisible = true,
} = {}) {
  if (!THREE) throw new TypeError('createVolumetricFx: THREE must be injected');
  if (!scene) throw new TypeError('createVolumetricFx: pass the main scene');
  if (!fxScene) throw new TypeError('createVolumetricFx: pass the dedicated fxScene');

  let tierName = CINEMATIC_FX_TIERS[tier] ? tier : 'medium';
  let fxSceneActive = false;
  let layerVisibleBool = layerVisible !== false;
  let disposed = false;
  let boundDepthTex = null;
  let boundWidth = 1;
  let boundHeight = 1;

  const clusters = new Map();
  const groundSites = collectGroundSites(sites);
  const groundFx = createGroundFx(THREE, { tier: tierName, atmoUniforms });
  detach(groundFx.mesh);
  detach(groundFx.light);
  scene.add?.(groundFx.light);
  scene.add?.(groundFx.mesh);
  groundFx.mesh.visible = layerVisibleBool;
  groundFx.light.visible = layerVisibleBool;

  const _transmittance = [1, 1, 1];
  const _siteEnu = new Float64Array(3);
  const _anchorEci = new Float64Array(3);
  const _surfaceEcef = new Float64Array(3);
  const _surfaceEci = new Float64Array(3);

  function rigForBody(vehicles, body) {
    if (!vehicles) return null;
    if (typeof vehicles.getRig === 'function') return vehicles.getRig(body.id);
    return vehicles.tracked?.get?.(body.id)?.rig ?? null;
  }

  function engineIdForBody(body, partId) {
    const node = body?.assembly?.nodes?.get?.(partId);
    return node?.capabilities?.resolvedEngine?.id ?? '';
  }

  function createRecord(body, rig, selection) {
    const { presetKey, layoutKey, candidates } = selection;
    const mapped = mapSlotsToEngines(layoutKey, candidates);
    const selected = mapped.selected.length > 0 ? mapped.selected : candidates.slice(0, 1);

    let zSum = 0;
    let zCount = 0;
    let radiusSum = 0;
    for (const entry of selected) {
      const node = engineNodePosition(entry.engine);
      const length = isNumber(entry.engine?.length) ? entry.engine.length : 0;
      zSum += node.z - length;
      zCount += 1;
      radiusSum += isNumber(entry.engine?.exitRadius) ? entry.engine.exitRadius : 0;
    }
    const aftZ = zCount > 0 ? zSum / zCount : 0;
    const preset = ENGINE_PLUME_PRESETS[presetKey];
    const exitDiameterM = zCount > 0 && radiusSum > 0
      ? (2 * radiusSum) / zCount
      : (preset?.exitRadiusM ? 2 * preset.exitRadiusM : DEFAULT_EXIT_DIAMETER_M);

    const bellMaterials = [];
    if (presetKey === 'mvac') {
      const seen = new Set();
      for (const entry of selected) {
        const mat = entry.engine?.mesh?.material;
        if (mat && !seen.has(mat)) {
          seen.add(mat);
          bellMaterials.push(mat);
        }
      }
    }

    const cluster = createPlumeCluster(THREE, {
      presetKey,
      layoutKey,
      tier: tierName,
      atmoUniforms,
    });
    const rcsMesh = cluster.rcsMesh;
    // RCS puffs are depth-tested against the hull in the main scene, never in the depth-sampling
    // fxScene. Keep the cluster's rigid alignment by giving them their own aligned group.
    cluster.group.remove?.(rcsMesh);
    cluster.group.position?.set?.(0, 0, aftZ);
    if (cluster.group.rotation) cluster.group.rotation.y = Math.PI / 2;
    cluster.group.scale?.set?.(1, 1, 1);

    const plumeOuter = new THREE.Group();
    plumeOuter.name = `volumetric-plume-${body.id}`;
    plumeOuter.add?.(cluster.group);

    const rcsOuter = new THREE.Group();
    rcsOuter.name = `volumetric-rcs-${body.id}`;
    const rcsAlign = new THREE.Group();
    rcsAlign.position?.set?.(0, 0, aftZ);
    if (rcsAlign.rotation) rcsAlign.rotation.y = Math.PI / 2;
    rcsAlign.scale?.set?.(1, 1, 1);
    rcsAlign.add?.(rcsMesh);
    rcsOuter.add?.(rcsAlign);
    scene.add?.(rcsOuter);

    const plumeParent = fxSceneActive ? fxScene : scene;
    plumeParent.add?.(plumeOuter);
    plumeOuter.visible = layerVisibleBool;
    rcsOuter.visible = layerVisibleBool;

    cluster.setDepthTexture(boundDepthTex, boundWidth, boundHeight);

    const record = {
      bodyId: body.id,
      body,
      rig,
      cluster,
      presetKey,
      layoutKey,
      slotPartIds: mapped.slotPartIds,
      throttleSlots: new Array(mapped.slotPartIds.length).fill(0),
      aftZ,
      exitDiameterM,
      bellMaterials,
      plumeOuter,
      rcsOuter,
      rcsAlign,
      rcsMesh,
      rcsPuffs: [],
      rootEci: new Float64Array(3),
      rootRender: new Float64Array(3),
      qRender: new Float64Array(4),
      ecef: new Float64Array(3),
      lla: new Float64Array(3),
      originRender: [0, 0, 0],
      upRender: [0, 1, 0],
      plumeOriginRender: [0, 0, 0],
      surfaceKind: 'ocean',
      siteHeadingRad: 0,
      heightAboveSurfaceM: FALLBACK_HEIGHT_M,
      surfaceSiteId: null,
      lastTick: null,
      lastEpoch: null,
      wasFiring: false,
      ignitionTick: null,
      activeEngines: 0,
      maxThrottle: 0,
      disposed: false,
    };
    clusters.set(body.id, record);
    return record;
  }

  function disposeRecord(record, bodyId) {
    if (!record || record.disposed) return;
    record.disposed = true;
    const id = bodyId ?? record.bodyId;
    detach(record.plumeOuter);
    detach(record.rcsOuter);
    record.rcsAlign?.remove?.(record.rcsMesh);
    record.plumeOuter?.remove?.(record.cluster?.group);
    for (const mat of record.bellMaterials ?? []) applyBellEmissive(mat, 0, 0, 0);
    record.cluster?.dispose?.();
    if (id !== undefined) clusters.delete(id);
  }

  function updateBodySurface(record, theta, origin) {
    let bestSite = null;
    let bestDistance = Infinity;
    let bestEnuZ = 0;
    for (const site of groundSites) {
      if (!site?.frame) continue;
      eciToSite(_siteEnu, site.frame, record.rootEci, theta);
      const horizontal = Math.hypot(_siteEnu[0], _siteEnu[1]);
      if (horizontal < bestDistance) {
        bestDistance = horizontal;
        bestSite = site;
        bestEnuZ = _siteEnu[2];
      }
    }
    if (bestSite && bestDistance <= SITE_MAX_DISTANCE_M) {
      const supportAltM = isNumber(bestSite.supportAltM) ? bestSite.supportAltM : 0;
      _siteEnu[0] = 0;
      _siteEnu[1] = 0;
      _siteEnu[2] = supportAltM;
      siteToEci(_anchorEci, bestSite.frame, _siteEnu, theta);
      origin.eciToRenderPos(record.originRender, _anchorEci);
      origin.localUpRender(record.upRender, _anchorEci, theta);
      record.heightAboveSurfaceM = bestEnuZ - supportAltM;
      record.surfaceKind = SITE_SURFACE_KIND[bestSite.type] ?? 'ocean';
      record.siteHeadingRad = isNumber(bestSite.heading) ? bestSite.heading : 0;
      record.surfaceSiteId = bestSite.id ?? null;
      return;
    }

    const lat = record.lla[0];
    const lon = record.lla[1];
    geodeticToEcef(_surfaceEcef, lat, lon, 0);
    ecefToEci(_surfaceEci, _surfaceEcef, theta);
    origin.eciToRenderPos(record.originRender, _surfaceEci);
    origin.localUpRender(record.upRender, _surfaceEci, theta);
    record.heightAboveSurfaceM = record.lla[2];
    record.surfaceKind = 'ocean';
    record.siteHeadingRad = 0;
    record.surfaceSiteId = null;
  }

  function collectRcsPuffs(record, body, session, tick) {
    const puffs = record.rcsPuffs;
    puffs.length = 0;
    const controller = session?.hardware?.get ? session.hardware.get(body.id) : null;
    const layout = controller?.rcsLayout?.();
    const duties = controller?.getRcsPendingDuties?.() ?? null;
    if (!layout || !Array.isArray(layout.thrusters) || !duties) return puffs;
    const stationZ = isNumber(controller.rcsStationZ?.()) ? controller.rcsStationZ() : 0;
    for (const thruster of layout.thrusters) {
      if (!((duties[thruster.id] ?? 0) > 0)) continue;
      if (puffs.length >= MAX_RCS_PUFFS) break;
      const bodyX = thruster.position.y;
      const bodyY = thruster.position.z;
      const bodyZ = thruster.position.x + stationZ;
      puffs.push({
        // Cluster local frame: +X downstream, exit plane at x = 0.
        position: [record.aftZ - bodyZ, bodyY, bodyX],
        direction: [-thruster.direction.x, thruster.direction.z, thruster.direction.y],
        startTick: tick,
      });
    }
    return puffs;
  }

  function clampsEngagedAndArmed(record, session) {
    if (!record.body?.constraint) return false;
    for (const partId of record.slotPartIds) {
      if (!partId) continue;
      const control = session?.controls?.get?.(partId);
      if (!control) continue;
      if (control.command?.run) return true;
      if (control.state?.phase === 'starting' || control.state?.phase === 'running') return true;
    }
    return false;
  }

  function finishRecordUpdate(record, body, session, sim, tick, epoch, theta, origin, cameraFar, exposure, dtS, alpha) {
    if (body.assembly) rootPositionEci(record.rootEci, body);
    else {
      record.rootEci[0] = body.r[0];
      record.rootEci[1] = body.r[1];
      record.rootEci[2] = body.r[2];
    }
    addRenderInterp(record.rootEci, body, alpha / SIM_HZ);
    origin.eciToRenderPos(record.rootRender, record.rootEci);
    try {
      origin.eciQuatToRenderQuat(record.qRender, body.q);
    } catch {
      record.qRender[0] = 0;
      record.qRender[1] = 0;
      record.qRender[2] = 0;
      record.qRender[3] = 1;
    }
    setObjectTransform(record.plumeOuter, record.rootRender, record.qRender);
    setObjectTransform(record.rcsOuter, record.rootRender, record.qRender);

    eciToEcef(record.ecef, record.rootEci, theta);
    ecefToGeodetic(record.lla, record.ecef);
    const bodyAltM = record.lla[2];
    const paPa = pressureAt(bodyAltM);
    updateBodySurface(record, theta, origin);

    rotateByRenderQuat(record.plumeOriginRender, record.qRender, 0, 0, record.aftZ);
    record.plumeOriginRender[0] += record.rootRender[0];
    record.plumeOriginRender[1] += record.rootRender[1];
    record.plumeOriginRender[2] += record.rootRender[2];

    const slots = record.throttleSlots;
    let active = 0;
    let maxThrottle = 0;
    let firing = false;
    for (let i = 0; i < slots.length; i += 1) {
      const partId = record.slotPartIds[i];
      let flow = 0;
      if (partId) {
        const state = session?.engineState ? session.engineState(partId) : null;
        const delivered = sim.engineDelivery?.get?.(partId) ?? 1;
        flow = clamp((state?.massFlowFraction ?? 0) * delivered, 0, 1);
        if (state?.phase === 'starting' || state?.phase === 'running' || flow > 0) firing = true;
      }
      slots[i] = flow;
      if (flow > 0) {
        active += 1;
        if (flow > maxThrottle) maxThrottle = flow;
      }
    }

    if (record.lastTick !== null && (tick < record.lastTick || epoch !== record.lastEpoch)) {
      record.wasFiring = false;
      record.ignitionTick = null;
    }
    if (firing) {
      if (!record.wasFiring) record.ignitionTick = tick;
      record.wasFiring = true;
    } else {
      record.wasFiring = false;
      record.ignitionTick = null;
    }
    record.lastTick = tick;
    record.lastEpoch = epoch;

    const rcsPuffs = collectRcsPuffs(record, body, session, tick);
    const frameMs = dtS > 0 ? dtS * 1000 : (1000 * DEFAULT_DT_S);
    const result = record.cluster.update({
      tick,
      alpha,
      paPa,
      throttles: slots,
      ignitionTick: record.ignitionTick,
      rcsPuffs,
      cameraFar,
      atmoTransmittance: _transmittance,
      screenCoverage: 0.25,
      frameMs,
      dtS,
      exposure,
    });
    record.activeEngines = result.activeEngines;
    record.maxThrottle = result.maxThrottle;
    if (record.presetKey === 'mvac' && record.bellMaterials.length > 0) {
      const rgb = result.bellEmissiveRgb;
      for (const mat of record.bellMaterials) applyBellEmissive(mat, rgb[0], rgb[1], rgb[2]);
    }
    return result;
  }

  function update({
    sim,
    session = null,
    origin,
    vehicles = null,
    camera = null,
    renderer = null,
    theta = null,
    dtS = DEFAULT_DT_S,
    interpAccS = 0,
    focusBodyId = null,
  } = {}) {
    if (disposed || !sim?.state?.bodies || !origin) return null;
    const tick = isNumber(sim.state.tick) ? sim.state.tick : 0;
    const epoch = session?.epoch ?? 0;
    const alpha = Math.max(0, isNumber(interpAccS) ? interpAccS : 0) * SIM_HZ;
    const thetaUse = isNumber(theta) ? theta : earthRotationAngle(tick, sim.state.theta0 ?? 0);
    const cameraFar = camera && isNumber(camera.far) && camera.far > 0 ? camera.far : DEFAULT_CAMERA_FAR_M;
    const exposure = renderer && isNumber(renderer.toneMappingExposure)
      ? renderer.toneMappingExposure : DEFAULT_EXPOSURE;
    const dt = isNumber(dtS) && dtS > 0 ? dtS : DEFAULT_DT_S;
    readAtmoTransmittance(atmoUniforms, _transmittance);

    for (const [bodyId, record] of [...clusters]) {
      if (!sim.state.bodies.has(bodyId)) disposeRecord(record, bodyId);
    }

    for (const body of sim.state.bodies.values()) {
      const rig = rigForBody(vehicles, body);
      if (!rig || !rig.engines || rig.engines.size === 0) {
        const stale = clusters.get(body.id);
        if (stale && stale.rig !== rig) disposeRecord(stale, body.id);
        continue;
      }
      let record = clusters.get(body.id);
      if (record && (record.rig !== rig || record.rig?.disposed)) {
        disposeRecord(record, body.id);
        record = null;
      }
      if (!record) {
        const selection = selectPresetAndLayout(body, rig, (partId) => engineIdForBody(body, partId));
        if (!selection) continue;
        record = createRecord(body, rig, selection);
      }
      record.body = body;
      finishRecordUpdate(
        record, body, session, sim, tick, epoch, thetaUse, origin, cameraFar, exposure, dt, alpha,
      );
    }

    let primary = null;
    if (focusBodyId && clusters.has(focusBodyId)) {
      const focused = clusters.get(focusBodyId);
      const firing = focused.activeEngines > 0 || focused.maxThrottle > 0;
      if (firing || focused.heightAboveSurfaceM < LOW_ALTITUDE_MAX_M) primary = focused;
    }
    if (!primary) {
      let bestHeight = Infinity;
      for (const record of clusters.values()) {
        const firing = record.activeEngines > 0 || record.maxThrottle > 0;
        if (!firing) continue;
        if (!(record.heightAboveSurfaceM < LOW_ALTITUDE_MAX_M)) continue;
        if (record.heightAboveSurfaceM < bestHeight) {
          bestHeight = record.heightAboveSurfaceM;
          primary = record;
        }
      }
    }
    groundFx.uniforms.uLogFar.value = Math.log2(cameraFar + 1);
    if (primary) {
      const thrustNorm = isNumber(primary.maxThrottle) && primary.maxThrottle > 0 ? primary.maxThrottle : 0;
      const activeEngines = primary.activeEngines ?? 0;
      const armed = clampsEngagedAndArmed(primary, session);
      const delugeActive = primary.surfaceKind === 'pad'
        && primary.heightAboveSurfaceM < DELUGE_MAX_HEIGHT_M
        && (thrustNorm > 0 || armed);
      groundFx.update({
        tick,
        alpha,
        epoch,
        surfaceKind: primary.surfaceKind,
        originRender: primary.originRender,
        upRender: primary.upRender,
        siteHeadingRad: primary.siteHeadingRad,
        deckVelocityRender: ZERO3,
        thrustNorm,
        heightAboveSurfaceM: primary.heightAboveSurfaceM,
        exitDiameterM: primary.exitDiameterM,
        activeEngines,
        delugeActive,
        plumeOriginRender: primary.plumeOriginRender,
        dtS: dt,
        exposure,
      });
    } else {
      groundFx.update({
        tick,
        alpha,
        epoch,
        surfaceKind: 'ocean',
        originRender: ZERO3,
        upRender: UP_Y,
        siteHeadingRad: 0,
        deckVelocityRender: ZERO3,
        thrustNorm: 0,
        heightAboveSurfaceM: FALLBACK_HEIGHT_M,
        exitDiameterM: DEFAULT_EXIT_DIAMETER_M,
        activeEngines: 0,
        delugeActive: false,
        plumeOriginRender: null,
        dtS: dt,
        exposure,
      });
    }
    return { clusters: clusters.size, primaryBodyId: primary?.bodyId ?? null };
  }

  function rebindDepth(depthTex, width, height) {
    boundDepthTex = depthTex ?? null;
    boundWidth = isNumber(width) && width > 0 ? width : 1;
    boundHeight = isNumber(height) && height > 0 ? height : 1;
    for (const record of clusters.values()) {
      record.cluster.setDepthTexture(boundDepthTex, boundWidth, boundHeight);
    }
    groundFx.setDepthTexture(boundDepthTex, boundWidth, boundHeight);
  }

  function setFxSceneActive(active) {
    fxSceneActive = Boolean(active);
    const plumeParent = fxSceneActive ? fxScene : scene;
    for (const record of clusters.values()) {
      attachTo(record.plumeOuter, plumeParent);
    }
    attachTo(groundFx.mesh, plumeParent);
  }

  function setTier(nextTier) {
    if (!CINEMATIC_FX_TIERS[nextTier]) return;
    tierName = nextTier;
    groundFx.setTier(nextTier);
    for (const record of clusters.values()) record.cluster.setTier(nextTier);
  }

  function setLayerVisible(visible) {
    layerVisibleBool = Boolean(visible);
    for (const record of clusters.values()) {
      if (record.plumeOuter) record.plumeOuter.visible = layerVisibleBool;
      if (record.rcsOuter) record.rcsOuter.visible = layerVisibleBool;
    }
    if (groundFx.mesh) groundFx.mesh.visible = layerVisibleBool;
    if (groundFx.light) groundFx.light.visible = layerVisibleBool;
    return layerVisibleBool;
  }

  function getClusterState(bodyId) {
    const record = clusters.get(bodyId);
    if (!record) return null;
    return {
      trigger: 'cluster',
      presetKey: record.presetKey,
      layoutKey: record.layoutKey,
      ignitionTick: record.ignitionTick,
      wasFiring: record.wasFiring,
      surfaceKind: record.surfaceKind,
      heightAboveSurfaceM: record.heightAboveSurfaceM,
      activeEngines: record.activeEngines,
      maxThrottle: record.maxThrottle,
    };
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    for (const [bodyId, record] of [...clusters]) {
      disposeRecord(record, bodyId);
    }
    detach(groundFx.mesh);
    detach(groundFx.light);
    groundFx.dispose?.();
  }

  return {
    clusters,
    groundFx,
    fxScene,
    setTier,
    rebindDepth,
    setFxSceneActive,
    setLayerVisible,
    update,
    getClusterState,
    get fxSceneActive() { return fxSceneActive; },
    get tier() { return tierName; },
    get layerVisible() { return layerVisibleBool; },
    dispose,
  };
}
