/**
 * S16 engine plumes and RCS cold-gas puffs.
 *
 * Plumes are procedural, additive two-layer cones attached to each engine's gimbal pivot:
 *   - a tight yellow-white inner core,
 *   - an orange outer expansion plume that widens and shifts toward violet-blue as ambient pressure
 *     drops.
 *
 * Length and radius follow `effectiveFlow = massFlowFraction * deliveredFraction` and a deterministic
 * flicker driven by the simulation tick (never `Math.random`). The manager reads the simulation only;
 * it never writes to `sim.state`.
 */

import { AIR } from '../../config/constants.js';

const MIN_FLOW = 1e-3;
const INNER_LENGTH_FACTOR = 2.2;
const OUTER_LENGTH_FACTOR = 4.0;
const INNER_RADIUS_FACTOR = 0.85;
const OUTER_RADIUS_FACTOR = 1.35;
const RCS_PUFF_RADIUS = 0.12;
const RCS_PUFF_LENGTH = 0.9;
const HALF_TURN = Math.PI;
const MACH_DIAMOND_OFFSETS = Object.freeze([1.2, 2.5, 3.9, 5.4]);

const clamp01 = (x) => (x < 0 ? 0 : x > 1 ? 1 : x);
const isNumber = (x) => typeof x === 'number' && Number.isFinite(x);

/** Deterministic per-engine phase in [0, 1). */
function phaseOf(id) {
  let hash = 0;
  for (let i = 0; i < id.length; i += 1) hash = (hash * 31 + id.charCodeAt(i)) % 9973;
  return hash / 9973;
}

/**
 * @param {object} options
 * @param {object} options.THREE  injected Three.js namespace
 * @param {number} [options.segments=16]
 */
export function createPlumeManager({ THREE, segments = 16, machDiamonds = true } = {}) {
  if (!THREE) throw new TypeError('createPlumeManager: THREE must be injected');
  const radialSegments = Math.max(3, Math.floor(segments));
  const plumes = new Map();
  const rcsPuffs = new Map();
  const attachedRigs = new Map();
  const group = new THREE.Group();
  group.name = 'plume-layer';
  let layerVisible = true;
  const geometries = [];
  const materials = [];
  const qualityState = { plumes: true, machDiamonds: !!machDiamonds };

  function material(color, opacity = 0.8) {
    const value = new THREE.MeshBasicMaterial({
      color,
      transparent: true,
      opacity,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
    });
    materials.push(value);
    return value;
  }

  /**
   * Cone aligned along the engine axis: wide nozzle exit (`nozzleRadius`) at z = 0,
   * tapering smoothly to `tailRadius` at z = -length.
   * With rotateX(+PI/2), Three.js +Y (radiusTop) maps to +Z (z=0 nozzle exit)
   * and -Y (radiusBottom) maps to -Z (z=-length aft tip).
   */
  function exhaustCone(nozzleRadius, tailRadius, length, color, ownedGeos, ownedMats) {
    const geometry = new THREE.CylinderGeometry(nozzleRadius, tailRadius, length, radialSegments, 1, true);
    if (geometry.rotateX) geometry.rotateX(HALF_TURN / 2);
    if (geometry.translate) geometry.translate(0, 0, -length / 2);
    geometries.push(geometry);
    ownedGeos?.push(geometry);
    const mat = material(color);
    ownedMats?.push(mat);
    return new THREE.Mesh(geometry, mat);
  }

  function attachRig(bodyId, rig) {
    for (const [partId, engine] of rig.engines) {
      const key = `${bodyId}/${partId}`;
      if (plumes.has(key)) continue;
      const group = new THREE.Group();
      group.name = `${key}-plume`;
      group.visible = false;
      // The bell now spans z = 0 (throat) to -length (exit); start the plume at the exit plane.
      group.position.z = -engine.length;
      const ownedGeos = [];
      const ownedMats = [];
      const inner = exhaustCone(
        engine.exitRadius * INNER_RADIUS_FACTOR,
        Math.max(0.02, engine.exitRadius * 0.08),
        engine.exitRadius * INNER_LENGTH_FACTOR,
        0xfff4cc,
        ownedGeos,
        ownedMats,
      );
      const outer = exhaustCone(
        engine.exitRadius * 0.96,
        engine.exitRadius * 0.32,
        engine.exitRadius * OUTER_LENGTH_FACTOR,
        0xff7a1a,
        ownedGeos,
        ownedMats,
      );
      group.add(inner);
      group.add(outer);

      // Supersonic Mach-diamond shock nodes (glow brightest at sea level, fade in vacuum).
      const diamonds = [];
      for (let i = 0; i < MACH_DIAMOND_OFFSETS.length; i += 1) {
        const diamondGeometry = new THREE.SphereGeometry(engine.exitRadius * 0.26, 8, 6);
        geometries.push(diamondGeometry);
        ownedGeos.push(diamondGeometry);
        const diamondMat = material(0xfff9e6, 0);
        ownedMats.push(diamondMat);
        const diamond = new THREE.Mesh(diamondGeometry, diamondMat);
        diamond.name = `${key}-mach-diamond-${i}`;
        diamond.position.z = -MACH_DIAMOND_OFFSETS[i] * engine.exitRadius;
        if (diamond.scale?.set) diamond.scale.set(1, 1, 1.8);
        diamond.visible = false;
        group.add(diamond);
        diamonds.push(diamond);
      }

      // Glowing nozzle exit disc.
      const glowGeometry = new THREE.CircleGeometry(engine.exitRadius * 0.92, radialSegments);
      geometries.push(glowGeometry);
      ownedGeos.push(glowGeometry);
      const glowMat = material(0xffd8a8, 0);
      ownedMats.push(glowMat);
      const glow = new THREE.Mesh(glowGeometry, glowMat);
      glow.name = `${key}-nozzle-glow`;
      glow.position.z = 0.01;
      glow.rotation.y = HALF_TURN; // face aft, down the plume axis
      glow.visible = false;
      group.add(glow);

      engine.pivot.add(group);
      plumes.set(key, {
        bodyId,
        engineId: partId,
        group,
        inner,
        outer,
        diamonds,
        glow,
        ownedGeos,
        ownedMats,
        flow: 0,
        pressurePa: AIR.seaLevelPressure,
        phase: phaseOf(key),
      });
    }
    attachedRigs.set(bodyId, rig);
  }

  function releaseOwned(entry) {
    for (const geometry of entry.ownedGeos ?? []) {
      geometry?.dispose?.();
      const index = geometries.indexOf(geometry);
      if (index >= 0) geometries.splice(index, 1);
    }
    for (const mat of entry.ownedMats ?? []) {
      mat?.dispose?.();
      const index = materials.indexOf(mat);
      if (index >= 0) materials.splice(index, 1);
    }
  }

  function detachRig(bodyId) {
    attachedRigs.delete(bodyId);
    for (const [key, entry] of plumes) {
      if (entry.bodyId !== bodyId) continue;
      entry.group.parent?.remove?.(entry.group);
      releaseOwned(entry);
      plumes.delete(key);
    }
    for (const [key, entry] of rcsPuffs) {
      if (entry.bodyId !== bodyId) continue;
      entry.group.parent?.remove?.(entry.group);
      releaseOwned(entry);
      rcsPuffs.delete(key);
    }
  }

  /** Live quality toggle: `false` hides plumes immediately and keeps them hidden. */
  function setQuality(next = {}) {
    if (typeof next.plumes === 'boolean') qualityState.plumes = next.plumes;
    if (typeof next.machDiamonds === 'boolean') qualityState.machDiamonds = next.machDiamonds;
    if (!qualityState.plumes) {
      for (const entry of plumes.values()) {
        entry.group.visible = false;
        for (const diamond of entry.diamonds) diamond.visible = false;
        if (entry.glow) entry.glow.visible = false;
      }
    } else if (!qualityState.machDiamonds) {
      for (const entry of plumes.values()) {
        for (const diamond of entry.diamonds) diamond.visible = false;
      }
    }
    return { ...qualityState };
  }

  /**
   * Directly update one plume. Public so tests and the future UI can drive a single engine without a
   * full simulation step.
   */
  function updateEngine(bodyId, engineId, { flow = 0, pressurePa = AIR.seaLevelPressure, tick = 0 } = {}) {
    const entry = plumes.get(`${bodyId}/${engineId}`);
    if (!entry) return null;
    const effectiveFlow = clamp01(isNumber(flow) ? flow : 0);
    const pressure = isNumber(pressurePa) ? pressurePa : AIR.seaLevelPressure;
    entry.flow = effectiveFlow;
    entry.pressurePa = pressure;
    entry.group.visible = layerVisible && qualityState.plumes && effectiveFlow >= MIN_FLOW;
    if (!entry.group.visible) return entry;

    const expansion = clamp01(1 - pressure / AIR.seaLevelPressure);
    const flicker = 1 + 0.05 * Math.sin(tick * 0.9 + entry.phase * Math.PI * 2);
    const lengthScale = (0.55 + 0.45 * effectiveFlow) * flicker;
    // The outer plume widens dramatically in vacuum (up to 4.2x the sea-level radius).
    const radiusScale = (0.85 + 0.15 * effectiveFlow) * (0.75 + 3.45 * expansion);

    entry.outer.scale.set(radiusScale, radiusScale, lengthScale);
    entry.inner.scale.set(radiusScale * 0.7, radiusScale * 0.7, lengthScale * 0.55);
    entry.outer.material.opacity = 0.25 + 0.55 * effectiveFlow;
    entry.inner.material.opacity = 0.4 + 0.6 * effectiveFlow;

    // RP-1 orange-amber at sea level -> translucent pale violet-blue in vacuum.
    if (entry.outer.material.color?.setRGB) {
      entry.outer.material.color.setRGB(
        1 - 0.46 * expansion,
        0.53 + 0.18 * expansion,
        0.13 + 0.87 * expansion,
      );
    }

    // Mach-diamond shock nodes fade as the plume expands: opacity ~ (1 - expansion)^1.6.
    const diamondStrength = qualityState.machDiamonds ? Math.pow(1 - expansion, 1.6) : 0;
    for (let i = 0; i < entry.diamonds.length; i += 1) {
      const diamond = entry.diamonds[i];
      diamond.visible = diamondStrength > 0.02;
      diamond.material.opacity = Math.min(1, 0.95 * diamondStrength * (0.5 + 0.5 * effectiveFlow));
      if (diamond.scale?.set) {
        const pulse = 0.85 + 0.15 * Math.sin(tick * 1.7 + entry.phase * 6 + i);
        diamond.scale.set(pulse, pulse, pulse * 1.8);
      }
    }

    // Nozzle exit glow (MVac gets a cherry-orange rim).
    if (entry.glow) {
      entry.glow.visible = effectiveFlow > 0.05;
      entry.glow.material.opacity = 0.15 + 0.75 * effectiveFlow;
      if (entry.glow.material.color?.setRGB) {
        entry.glow.material.color.setRGB(1, 0.55 + 0.35 * expansion, 0.25 + 0.6 * expansion);
      }
    }
    return entry;
  }

  function buildRcsPuffs(bodyId, controller, rig) {
    const layout = controller.rcsLayout?.();
    if (!layout || !Array.isArray(layout.thrusters)) return;
    const stationZ = controller.rcsStationZ?.() ?? 0;
    for (const thruster of layout.thrusters) {
      const key = `${bodyId}/${thruster.id}`;
      if (rcsPuffs.has(key)) continue;
      const geometry = new THREE.CylinderGeometry(0.001, RCS_PUFF_RADIUS, RCS_PUFF_LENGTH, 8, 1, true);
      geometries.push(geometry);
      const ownedGeos = [geometry];
      const ownedMats = [];
      const group = new THREE.Group();
      group.name = `${key}-puff`;
      group.position.set(thruster.position.y, thruster.position.z, thruster.position.x + stationZ);
      const rcsMat = material(0xffffff);
      ownedMats.push(rcsMat);
      const mesh = new THREE.Mesh(geometry, rcsMat);
      mesh.position.set(0, 0, -RCS_PUFF_LENGTH / 2);
      group.add(mesh);
      const direction = new THREE.Vector3(thruster.direction.y, thruster.direction.z, thruster.direction.x);
      if (direction.normalize) direction.normalize();
      if (group.quaternion?.setFromUnitVectors && THREE.Vector3) {
        const axis = new THREE.Vector3(0, 1, 0);
        group.quaternion.setFromUnitVectors(axis, direction);
      }
      group.visible = false;
      rig.group.add(group);
      rcsPuffs.set(key, { bodyId, group, mesh, ownedGeos, ownedMats });
    }
  }

  function sync(sim, session, vehicleManager) {
    if (!sim?.state?.bodies) throw new TypeError('plumes.sync: pass a simulation');
    if (!vehicleManager?.tracked) throw new TypeError('plumes.sync: pass a vehicle mesh manager');

    for (const body of sim.state.bodies.values()) {
      const record = vehicleManager.tracked.get(body.id);
      if (!record) continue;
      // A staging rebuild replaces the rig under the same body id; reattach or the plumes stay
      // parented to the disposed meshes.
      if (attachedRigs.get(body.id) !== record.rig) {
        if (attachedRigs.has(body.id)) detachRig(body.id);
        attachRig(body.id, record.rig);
      }
      const controller = session?.hardware?.get ? session.hardware.get(body.id) : null;
      if (controller) buildRcsPuffs(body.id, controller, record.rig);

      for (const partId of record.rig.engines.keys()) {
        const state = session?.engineState ? session.engineState(partId) : null;
        const flow = (state?.massFlowFraction ?? 0) * (sim.engineDelivery.get(partId) ?? 1);
        const pressure = session?.ambientPressureFor ? session.ambientPressureFor(partId) : AIR.seaLevelPressure;
        updateEngine(body.id, partId, { flow, pressurePa: pressure, tick: sim.state.tick });
      }

      if (controller?.getRcsPendingDuties) {
        const duties = controller.getRcsPendingDuties() ?? {};
        for (const [key, entry] of rcsPuffs) {
          if (entry.bodyId !== body.id) continue;
          const thrusterId = key.slice(body.id.length + 1);
          entry.group.visible = layerVisible && (duties[thrusterId] ?? 0) > 0;
        }
      }
    }

    for (const bodyId of [...new Set([...plumes.values()].map((entry) => entry.bodyId))]) {
      if (!sim.state.bodies.has(bodyId)) detachRig(bodyId);
    }
    return { plumes: plumes.size, rcsPuffs: rcsPuffs.size };
  }

  function setLayerVisible(visible) {
    layerVisible = Boolean(visible);
    group.visible = layerVisible;
    if (!layerVisible) {
      for (const entry of plumes.values()) entry.group.visible = false;
      for (const entry of rcsPuffs.values()) entry.group.visible = false;
    }
    return layerVisible;
  }

  function dispose() {
    for (const entry of plumes.values()) entry.group.parent?.remove?.(entry.group);
    for (const entry of rcsPuffs.values()) entry.group.parent?.remove?.(entry.group);
    plumes.clear();
    rcsPuffs.clear();
    attachedRigs.clear();
    for (const geometry of geometries) geometry?.dispose?.();
    for (const value of materials) value?.dispose?.();
  }

  return { plumes, rcsPuffs, attachedRigs, group, setLayerVisible, get layerVisible() { return layerVisible; }, attachRig, detachRig, setQuality, updateEngine, sync, dispose };
}
