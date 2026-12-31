// ZADS-6C: one plume draw per booster cluster plus pooled RCS puffs. THREE is injected.
// Cluster local frame: +x downstream, nozzle exit plane at x = 0, ring angle = atan(z, y).
// atmoUniforms is accepted for API symmetry; the plume only needs atmoTransmittance.
import { SIM_HZ, AIR } from '../../config/constants.js';
import {
  ENGINE_PLUME_PRESETS, CINEMATIC_FX_TIERS, computePlumeFlow, deterministicPlumeTimeS,
  teaTebFlashIntensity, updateBellEmissiveTemp, bellTempToEmissiveRgb, adaptiveStepCount,
} from './plume-physics.js';
import {
  PLUME_CLUSTER_VERT_GLSL, buildPlumeRaymarchFrag, buildLowTierPlumeVert, buildLowTierPlumeFrag,
  buildRcsPuffVert, buildRcsPuffFrag,
} from './plume-glsl.js';

const ring = (radius, count, phase = 0) => Object.freeze({ radius, count, phase });
const layout = (...rings) => Object.freeze(rings);
const F9_NINE = layout(ring(0, 1), ring(1.25, 8));
export const CLUSTER_RING_LAYOUTS = Object.freeze({
  f9s1: F9_NINE,
  f9s2: layout(ring(0, 1)),
  fhCore: F9_NINE,
  fhBooster: F9_NINE,
  superheavy: layout(ring(1.2, 3), ring(2.8, 10, 0.1), ring(4.2, 20)),
});

const MAX_ENGINES = 33;
const MAX_PUFFS = 16;
const PUFF_LIFE_S = 0.3;
const clamp01 = (x) => (x > 0 ? (x < 1 ? x : 1) : 0);

function nozzlesOf(rings) {
  const out = [];
  for (const r of rings) {
    for (let k = 0; k < r.count; k += 1) {
      const a = r.phase + (2 * Math.PI * k) / r.count;
      out.push([r.radius * Math.cos(a), r.radius * Math.sin(a)]);
    }
  }
  return out;
}

function halfGapOf(nozzles) {
  let min = Infinity;
  for (let i = 0; i < nozzles.length; i += 1) {
    for (let j = i + 1; j < nozzles.length; j += 1) {
      min = Math.min(min, Math.hypot(nozzles[i][0] - nozzles[j][0], nozzles[i][1] - nozzles[j][1]));
    }
  }
  return Number.isFinite(min) ? min / 2 : 0;
}

export function createPlumeCluster(THREE, {
  presetKey = 'merlin1d', layoutKey = 'f9s1', tier = 'medium', atmoUniforms = null,
} = {}) {
  if (!THREE) throw new TypeError('createPlumeCluster: THREE must be injected');
  const preset = ENGINE_PLUME_PRESETS[presetKey];
  const rings = CLUSTER_RING_LAYOUTS[layoutKey];
  if (!preset || !rings) throw new RangeError(`createPlumeCluster: unknown preset or layout ${presetKey}/${layoutKey}`);
  const nozzles = nozzlesOf(rings);
  const count = nozzles.length;
  const outerR = Math.max(...rings.map((r) => r.radius));
  let tierName = CINEMATIC_FX_TIERS[tier] ? tier : 'medium';

  const scalar = (value = 0) => ({ value });
  const v3 = (x, y, z) => ({ value: new THREE.Vector3(x, y, z) });
  const ringUniform = [];
  for (let i = 0, first = 0; i < 3; i += 1) {
    const r = rings[i];
    ringUniform.push(new THREE.Vector4(r?.radius ?? 0, r?.count ?? 0, r?.phase ?? 0, first));
    first += r?.count ?? 0;
  }
  const uniforms = {
    uLen: scalar(1), uBoundR: scalar(1), uRe: scalar(preset.exitRadiusM), uRj: scalar(preset.exitRadiusM),
    uExpK: scalar(1), uSpread: scalar(0), uL: scalar(1), uSM: scalar(1), uShock: scalar(), uAB: scalar(),
    uTimeS: scalar(), uTeaTeb: scalar(), uSootExt: scalar(preset.sootExt), uGain: scalar(3),
    uHalfGap: scalar(halfGapOf(nozzles)), uClusterR: scalar(outerR), uActiveCount: scalar(), uThrAvg: scalar(),
    uThr: { value: new Array(MAX_ENGINES).fill(0) }, uRing: { value: ringUniform }, uStepCount: scalar(1),
    uCoreRgb: v3(...preset.coreRgb), uShearRgb: v3(...preset.shearRgb), uAtmoT: v3(1, 1, 1),
    uDepth: scalar(null), uResolution: { value: new THREE.Vector2(1, 1) },
    uLogFar: scalar(Math.log2(5e8 + 1)), uHasDepth: scalar(), uPuffRadius: scalar(0.35),
    uOutputSrgb: scalar(), uExposure: scalar(1),
  };

  const shader = (vertexShader, fragmentShader, blendDst, extra) => new THREE.ShaderMaterial({
    glslVersion: THREE.GLSL3 ?? '300 es',
    vertexShader,
    fragmentShader,
    uniforms,
    transparent: true,
    depthWrite: false,
    blending: THREE.CustomBlending,
    blendSrc: THREE.OneFactor,
    blendDst,
    // Additive layers leave destination alpha alone, so a post-fx composite is not darkened.
    ...extra,
  });
  const additive = () => ({ blendSrcAlpha: THREE.ZeroFactor, blendDstAlpha: THREE.OneFactor });

  const group = new THREE.Group();
  group.name = `plume-cluster-${layoutKey}`;
  let mesh = null;
  let builtTier = null;

  function buildRaymarch() {
    const geometry = new THREE.CylinderGeometry(1, 1, 1, 24, 1, false);
    geometry.rotateZ(-Math.PI / 2);
    geometry.translate(0.5, 0, 0);
    const material = shader(
      PLUME_CLUSTER_VERT_GLSL,
      buildPlumeRaymarchFrag({ steps: CINEMATIC_FX_TIERS[tierName].raymarchSteps }),
      THREE.OneMinusSrcAlphaFactor,
      { side: THREE.BackSide, depthTest: uniforms.uHasDepth.value === 0 },
    );
    return new THREE.Mesh(geometry, material);
  }

  function buildLow() {
    const base = new THREE.CylinderGeometry(1, 1, 1, 12, 24, true);
    base.rotateZ(-Math.PI / 2);
    base.translate(0.5, 0, 0);
    const geometry = new THREE.InstancedBufferGeometry();
    geometry.setIndex(base.index);
    geometry.setAttribute('position', base.attributes.position);
    const offsets = new Float32Array(count * 3);
    nozzles.forEach(([y, z], i) => offsets.set([0, y, z], i * 3));
    geometry.setAttribute('aOffset', new THREE.InstancedBufferAttribute(offsets, 3));
    geometry.setAttribute('aThrottle', new THREE.InstancedBufferAttribute(new Float32Array(count), 1));
    geometry.instanceCount = count;
    const material = shader(buildLowTierPlumeVert(), buildLowTierPlumeFrag(), THREE.OneFactor, additive());
    return new THREE.Mesh(geometry, material);
  }

  function dropMesh() {
    if (!mesh) return;
    group.remove(mesh);
    mesh.geometry.dispose();
    mesh.material.dispose();
    mesh = null;
  }

  function buildMesh() {
    if (builtTier === tierName) return;
    const visible = mesh?.visible ?? false;
    dropMesh();
    mesh = CINEMATIC_FX_TIERS[tierName].raymarchSteps > 0 ? buildRaymarch() : buildLow();
    mesh.name = 'plume';
    mesh.frustumCulled = false;
    mesh.renderOrder = 10;
    mesh.visible = visible;
    group.add(mesh);
    uniforms.uGain.value = tierName === 'low' ? 1 : 3.2;
    uniforms.uOutputSrgb.value = tierName === 'low' ? 1 : 0;
    builtTier = tierName;
  }
  buildMesh();

  const puffGeometry = new THREE.SphereGeometry(1, 24, 16);
  const puffStarts = new THREE.InstancedBufferAttribute(new Float32Array(MAX_PUFFS), 1);
  puffGeometry.setAttribute('aStartS', puffStarts);
  const puffMaterial = shader(buildRcsPuffVert(), buildRcsPuffFrag(), THREE.OneMinusSrcAlphaFactor, additive());
  const puffs = new THREE.InstancedMesh(puffGeometry, puffMaterial, MAX_PUFFS);
  puffs.name = 'rcs-puffs';
  puffs.frustumCulled = false;
  puffs.visible = false;
  puffs.count = 0;
  group.add(puffs);
  const matrix = new THREE.Matrix4();
  const quat = new THREE.Quaternion();
  const axisX = new THREE.Vector3(1, 0, 0);
  const dir = new THREE.Vector3();
  const pos = new THREE.Vector3();
  const one = new THREE.Vector3(1, 1, 1);

  const ambient = AIR.seaLevelTemperature;
  let bellTempK = ambient;
  let lastTick = null;
  let lastPuffS = -Infinity;
  const bellRgb = [0, 0, 0];
  const flow = {};
  const flowArgs = { throttle: 0, paPa: 0, preset, out: flow };
  const result = { visible: false, activeEngines: 0, maxThrottle: 0, flow, bellEmissiveRgb: bellRgb, effectiveSteps: 0 };

  function writePuffs(list) {
    const n = Math.min(list.length, MAX_PUFFS);
    if (n === 0) return; // keep the last jets so they can fade out
    lastPuffS = -Infinity;
    for (let i = 0; i < n; i += 1) {
      const p = list[i];
      pos.set(p.position[0], p.position[1], p.position[2]);
      dir.set(p.direction[0], p.direction[1], p.direction[2]).normalize();
      quat.setFromUnitVectors(axisX, dir);
      puffs.setMatrixAt(i, matrix.compose(pos, quat, one));
      const startS = p.startTick / SIM_HZ;
      puffStarts.array[i] = startS;
      lastPuffS = Math.max(lastPuffS, startS);
    }
    puffs.count = n;
    puffs.instanceMatrix.needsUpdate = true;
    puffStarts.needsUpdate = true;
  }

  // throttles: one number for all engines, or an array indexed like the ring layout.
  function update({
    tick, alpha = 0, paPa, throttles = 0, ignitionTick = null, rcsPuffs = null, cameraFar = 5e8,
    atmoTransmittance = [1, 1, 1], screenCoverage = 0.25, frameMs = 16.6, dtS = 1 / 60, exposure = 1.0,
  } = {}) {
    const uThr = uniforms.uThr.value;
    let active = 0;
    let sum = 0;
    let max = 0;
    for (let i = 0; i < MAX_ENGINES; i += 1) {
      const t = i < count ? clamp01(typeof throttles === 'number' ? throttles : throttles?.[i]) : 0;
      uThr[i] = t;
      if (t > 0) {
        active += 1;
        sum += t;
        if (t > max) max = t;
      }
    }
    const flash = ignitionTick === null ? 0 : teaTebFlashIntensity(tick, ignitionTick, preset.teaTebFlashS);
    // Flash before thrust: nozzles get a token throttle so the shader still draws the glow.
    if (active === 0 && flash > 0) for (let i = 0; i < count; i += 1) uThr[i] = 1e-3;
    const mean = active ? sum / active : 0;

    flowArgs.throttle = mean;
    flowArgs.paPa = paPa;
    computePlumeFlow(flowArgs);
    uniforms.uRe.value = flow.re;
    uniforms.uRj.value = flow.rj;
    uniforms.uExpK.value = flow.expK;
    uniforms.uSpread.value = flow.spread;
    uniforms.uL.value = flow.L;
    uniforms.uSM.value = flow.sM;
    uniforms.uShock.value = flow.shock;
    uniforms.uAB.value = flow.uAB;
    uniforms.uLen.value = flow.len;
    uniforms.uBoundR.value = flow.boundR + outerR;
    uniforms.uTimeS.value = deterministicPlumeTimeS(tick, alpha);
    uniforms.uTeaTeb.value = flash;
    uniforms.uActiveCount.value = active;
    uniforms.uThrAvg.value = active ? mean : 1e-3;
    uniforms.uAtmoT.value.set(atmoTransmittance[0], atmoTransmittance[1], atmoTransmittance[2]);
    uniforms.uLogFar.value = Math.log2(cameraFar + 1);
    uniforms.uExposure.value = exposure;
    uniforms.uGain.value = (tierName === 'low' ? 1 : 3.2)
      * Math.min(1.3, Math.max(0.35, 0.87 / Math.max(exposure, 1e-3)));

    const steps = adaptiveStepCount(CINEMATIC_FX_TIERS[tierName].raymarchSteps, screenCoverage, frameMs);
    uniforms.uStepCount.value = steps;
    mesh.visible = active > 0 || flash > 0;
    if (tierName === 'low') {
      const attr = mesh.geometry.attributes.aThrottle;
      for (let i = 0; i < count; i += 1) attr.array[i] = Math.max(uThr[i], 0.5 * flash);
      attr.needsUpdate = true;
    }

    if (preset.bellThermal) {
      if (lastTick !== null && tick < lastTick) bellTempK = ambient;
      const dt = lastTick === null || tick < lastTick ? dtS : (tick - lastTick) / SIM_HZ;
      bellTempK = updateBellEmissiveTemp(bellTempK, max, dt);
      bellTempToEmissiveRgb(bellTempK, bellRgb);
    }
    lastTick = tick;

    if (rcsPuffs) writePuffs(rcsPuffs);
    const age = uniforms.uTimeS.value - lastPuffS;
    puffs.visible = puffs.count > 0 && age < PUFF_LIFE_S;

    result.visible = mesh.visible;
    result.activeEngines = active;
    result.maxThrottle = max;
    result.effectiveSteps = steps;
    return result;
  }

  return {
    group,
    uniforms,
    get mesh() { return mesh; },
    rcsMesh: puffs,
    update,
    setTier(nextTier) {
      if (!CINEMATIC_FX_TIERS[nextTier]) return;
      tierName = nextTier;
      buildMesh();
    },
    // Scene depth (log depth). It must not be attached to the framebuffer the plume draws into.
    setDepthTexture(tex, width = tex?.image?.width, height = tex?.image?.height) {
      uniforms.uDepth.value = tex ?? null;
      uniforms.uHasDepth.value = tex ? 1 : 0;
      if (width > 0 && height > 0) uniforms.uResolution.value.set(width, height);
      if (tierName !== 'low') mesh.material.depthTest = !tex;
    },
    dispose() {
      dropMesh();
      builtTier = null;
      group.remove(puffs);
      puffGeometry.dispose();
      puffMaterial.dispose();
      puffs.dispose?.();
    },
  };
}
