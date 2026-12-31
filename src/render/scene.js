/**
 * S17 master render engine.
 *
 * Wires the floating origin, vehicle meshes, plumes, Earth/sky, debug overlays, the nine-camera rig
 * and the local/planet view into one Three.js renderer. The S16 engine API stays intact.
 *
 * Three.js is injected exactly once here; every child module receives the same namespace. That is
 * what lets `tests/render/s16.test.mjs` and `tests/render/s17.test.mjs` exercise the whole engine
 * with a zero-dependency stub.
 *
 * The engine is deliberately read-only with respect to `sim.state`: it samples bodies, sessions and
 * the ephemeris, and never writes simulation fields.
 */

import { EARTH } from '../config/constants.js';
import { earthRotationAngle, ecefToGeodetic, siteToEci } from '../frames/frames.js';
import { addRenderInterp } from './interp.js';
import { createEphemeris } from '../world/ephemeris.js';
import { createFloatingOrigin } from './floating-origin.js';
import { resolveQuality } from './quality.js';
import { createVehicleMeshManager } from './models/vehicle-mesh.js';
import { createPlumeManager } from './plume/plume.js';
import { createEarthSky } from './earth-sky.js';
import { createDebugOverlays } from './fx/debug-overlays.js';
import { createCameraRig } from './cameras.js';
import { createPlanetView } from './planet-view.js';
import { createSceneryManager } from './scenery.js';
import { createPostFx } from './fx/post-fx.js';
import { createVolumetricFx } from './fx/volumetric-fx.js';
import { detectHalfFloatRenderSupport } from './atmosphere/luts.js';

const CAMERA_FOV_DEG = 55;
const CAMERA_NEAR_M = 0.2;
const CAMERA_FAR_M = 5e8;
// Matches earth-sky's deep-space background; earth-sky.update() blends it to daytime blue near
// the ground (M1-FIX-1).
const BACKGROUND = 0x04070d;

const isNumber = (x) => typeof x === 'number' && Number.isFinite(x);
const DEFAULT_FRAME_DT_S = 1 / 60;
const MAX_FRAME_DT_S = 0.1;

function nowMs() {
  return typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now();
}

function pixelRatio() {
  return typeof devicePixelRatio === 'number' && devicePixelRatio > 0 ? devicePixelRatio : 1;
}

function supportsVolumetricFx(THREE) {
  return Boolean(THREE)
    && typeof THREE.ShaderMaterial === 'function'
    && typeof THREE.InstancedMesh === 'function'
    && typeof THREE.InstancedBufferGeometry === 'function'
    && typeof THREE.InstancedBufferAttribute === 'function'
    && typeof THREE.WebGLRenderTarget === 'function'
    && typeof THREE.DepthTexture === 'function'
    && typeof THREE.OrthographicCamera === 'function'
    && typeof THREE.Vector2 === 'function'
    && typeof THREE.Vector4 === 'function'
    && typeof THREE.Matrix4 === 'function';
}

/**
 * @param {object} options
 * @param {object} options.THREE       injected Three.js namespace
 * @param {object|null} [options.canvas]
 * @param {string|object} [options.quality='medium']
 * @param {object} [options.overlays={}]
 * @param {object|null} [options.ephemeris]
 * @param {object|null} [options.sites]
 * @param {string|null} [options.earthTextureUrl]
 * @param {string|null} [options.earthNightUrl] optional night-lights texture for the planet
 * @param {object} [options.sceneryOptions] S21 scenery toggles (pads/landingZones/droneships/showoffVehicles/cullAltitudeM)
 * @param {'volumetric'|'legacy'} [options.cinematicFxMode='volumetric'] ZADS-6C/6D + HDR post-fx pipeline
 */
export function createRenderEngine({
  THREE,
  canvas = null,
  quality = 'medium',
  overlays = {},
  ephemeris = null,
  sites = null,
  viewpoints = null,
  earthTextureUrl = null,
  earthNightUrl = null,
  sceneryOptions = {},
  atmosphereMode = 'hillaire',
  isMobile = false,
  forceRgba8Fallback = false,
  cinematicFxMode = 'volumetric',
} = {}) {
  if (!THREE) throw new TypeError('createRenderEngine: THREE must be injected');
  if (typeof THREE.WebGLRenderer !== 'function') throw new TypeError('createRenderEngine: the injected THREE has no WebGLRenderer');

  const useVolumetricFx = cinematicFxMode !== 'legacy' && supportsVolumetricFx(THREE);
  const effectiveCinematicFxMode = useVolumetricFx ? 'volumetric' : 'legacy';
  let qualityState = resolveQuality(quality);
  const scene = new THREE.Scene();
  if (THREE.Color) scene.background = new THREE.Color(BACKGROUND);
  const camera = new THREE.PerspectiveCamera(CAMERA_FOV_DEG, 1, CAMERA_NEAR_M, CAMERA_FAR_M);
  const origin = createFloatingOrigin();

  let width = canvas?.clientWidth || canvas?.width || 1;
  let height = canvas?.clientHeight || canvas?.height || 1;
  const renderer = new THREE.WebGLRenderer({
    canvas,
    antialias: qualityState.antialias,
    logarithmicDepthBuffer: true,
    powerPreference: 'high-performance',
  });
  renderer.setPixelRatio(Math.min(pixelRatio(), qualityState.pixelRatioCap));
  renderer.setSize(width, height, false);
  applyRendererQuality();
  // M1-FIX-3: Procedural sky/ground IBL environment map so metallic, titanium, carbon-fiber and
  // glossy white PBR materials reflect real daylight instead of pitch black.
  let envRenderTarget = null;
  if (atmosphereMode === 'legacy' && typeof THREE.PMREMGenerator === 'function' && typeof THREE.MeshBasicMaterial === 'function' && typeof THREE.SphereGeometry === 'function') {
    try {
      const pmrem = new THREE.PMREMGenerator(renderer);
      const envScene = new THREE.Scene();
      const skyGeo = new THREE.SphereGeometry(50, 24, 12);
      const skyMat = new THREE.MeshBasicMaterial({ color: 0x6ea8e8, side: THREE.BackSide });
      envScene.add(new THREE.Mesh(skyGeo, skyMat));
      const gndGeo = new THREE.PlaneGeometry(120, 120);
      gndGeo.rotateX(-Math.PI / 2);
      const gndMat = new THREE.MeshBasicMaterial({ color: 0x3b4248 });
      const gnd = new THREE.Mesh(gndGeo, gndMat);
      gnd.position.y = -2;
      envScene.add(gnd);
      const sunGeo = new THREE.SphereGeometry(5, 12, 8);
      const sunMat = new THREE.MeshBasicMaterial({ color: 0xfff4d8 });
      const sunBlob = new THREE.Mesh(sunGeo, sunMat);
      sunBlob.position.set(22, 28, 18);
      envScene.add(sunBlob);
      envRenderTarget = pmrem.fromScene(envScene, 0.04);
      scene.environment = envRenderTarget.texture;
      if ('environmentIntensity' in scene) scene.environmentIntensity = 0.85;
      skyGeo.dispose(); skyMat.dispose();
      gndGeo.dispose(); gndMat.dispose();
      sunGeo.dispose(); sunMat.dispose();
      pmrem.dispose();
    } catch {
      // Headless or software WebGL fallback — safely ignore.
    }
  }

  const vehicles = createVehicleMeshManager({
    THREE,
    scene,
    segments: qualityState.rocketSegments,
    detailLevel: qualityState.detailLevel,
    textureSize: qualityState.textureSize,
  });
  vehicles.setShadows(Boolean(qualityState.shadows));
  const plumes = createPlumeManager({
    THREE,
    segments: qualityState.rocketSegments,
    machDiamonds: qualityState.machDiamonds,
  });
  if (useVolumetricFx) plumes.setQuality({ ...qualityState, plumes: false });
  const resolvedEphemeris = ephemeris ?? createEphemeris();
  const earthSky = createEarthSky({
    THREE,
    scene,
    quality: qualityState,
    ephemeris: resolvedEphemeris,
    sites,
    earthTextureUrl,
    earthNightUrl,
    atmosphereMode,
    renderer,
    isMobile,
    forceRgba8Fallback,
  });
  const overlaysMgr = createDebugOverlays({ THREE, scene });
  if (overlays && typeof overlays === 'object') overlaysMgr.setFlags(overlays);

  const cameraRig = createCameraRig({ camera, origin, sites, canvas, viewpoints });
  const planetView = createPlanetView({ THREE, scene });
  const scenery = createSceneryManager({ THREE, scene, sites, options: sceneryOptions });
  scenery.setQuality(qualityState);
  // Patch every opaque PBR material already in the scene (scenery, overlays, vehicle layer). New
  // vehicle rigs are patched lazily when they are first built in sync().
  earthSky.patchAtmosphereMaterials?.();
  let fxScene = null;
  let postFx = null;
  let volumetricFx = null;
  let groundFx = null;
  const drawingBufferSize = () => {
    const dpr = renderer.getPixelRatio
      ? renderer.getPixelRatio()
      : Math.min(pixelRatio(), qualityState.pixelRatioCap);
    return {
      width: Math.max(1, Math.round(width * dpr)),
      height: Math.max(1, Math.round(height * dpr)),
    };
  };
  if (useVolumetricFx) {
    fxScene = new THREE.Scene();
    const bufferSize = drawingBufferSize();
    postFx = createPostFx(THREE, {
      tier: qualityState.preset,
      width: bufferSize.width,
      height: bufferSize.height,
      forceRgba8Fallback: forceRgba8Fallback
        || (typeof renderer.getContext === 'function'
          && !detectHalfFloatRenderSupport(renderer, { forceRgba8Fallback })),
      useMsaa: false,
    });
    volumetricFx = createVolumetricFx({
      THREE,
      scene,
      fxScene,
      tier: qualityState.preset,
      sites,
      atmoUniforms: earthSky.atmoUniforms ?? null,
    });
    groundFx = volumetricFx.groundFx;
    rebindFxDepth();
  }
  const cameraState = cameraRig.state;
  let focusBodyId = null;
  let focusSiteId = null;
  let lastStats = { bodiesRendered: 0, meshCount: 0 };
  let lastPatchedMeshCount = 0;
  let lastSyncMs = null;
  let contextLost = false;
  let lastTimeS = 0;
  let lastHeatHazeStrength = 0;
  const lastHeatHazeCenter = [0.5, 0.5];
  const _focusSiteEci = new Float64Array(3);
  const _focusSiteEnu = new Float64Array(3);
  const _focusSiteVelocity = new Float64Array(3);
  const _focusSiteAnchor = { r: _focusSiteEci, v: _focusSiteVelocity };
  const _focusBodyInterpEci = new Float64Array(3);
  let lastTheta = 0;
  const _camRight = new Float64Array(3);
  const _camUp = new Float64Array(3);
  const _camFwd = new Float64Array(3);
  const _enuEast = new Float64Array(3);
  const _enuNorth = new Float64Array(3);
  const _enuUp = new Float64Array(3);
  const _projPos = new Float64Array(3);

  function readCameraBasis(rightOut, upOut, fwdOut) {
    const q = camera.quaternion;
    const isIdentityQ = !q || (Math.abs(q.x) < 1e-12 && Math.abs(q.y) < 1e-12 && Math.abs(q.z) < 1e-12 && Math.abs((q.w ?? 1) - 1) < 1e-12);
    const lt = camera.lookTarget;
    if (isIdentityQ && lt && isNumber(lt.x) && isNumber(lt.y) && isNumber(lt.z)) {
      const fx = lt.x - camera.position.x;
      const fy = lt.y - camera.position.y;
      const fz = lt.z - camera.position.z;
      const fl = Math.hypot(fx, fy, fz);
      if (fl > 1e-9) {
        fwdOut[0] = fx / fl; fwdOut[1] = fy / fl; fwdOut[2] = fz / fl;
        const ux = camera.up?.x ?? 0;
        const uy = camera.up?.y ?? 1;
        const uz = camera.up?.z ?? 0;
        let rx = fwdOut[1] * uz - fwdOut[2] * uy;
        let ry = fwdOut[2] * ux - fwdOut[0] * uz;
        let rz = fwdOut[0] * uy - fwdOut[1] * ux;
        let rl = Math.hypot(rx, ry, rz);
        if (rl < 1e-9) {
          rx = 1; ry = 0; rz = 0; rl = 1;
        }
        rightOut[0] = rx / rl; rightOut[1] = ry / rl; rightOut[2] = rz / rl;
        upOut[0] = rightOut[1] * fwdOut[2] - rightOut[2] * fwdOut[1];
        upOut[1] = rightOut[2] * fwdOut[0] - rightOut[0] * fwdOut[2];
        upOut[2] = rightOut[0] * fwdOut[1] - rightOut[1] * fwdOut[0];
        return true;
      }
    }
    const x = q?.x ?? 0;
    const y = q?.y ?? 0;
    const z = q?.z ?? 0;
    const w = q?.w ?? 1;
    rightOut[0] = 1 - 2 * (y * y + z * z);
    rightOut[1] = 2 * (x * y + w * z);
    rightOut[2] = 2 * (x * z - w * y);
    upOut[0] = 2 * (x * y - w * z);
    upOut[1] = 1 - 2 * (x * x + z * z);
    upOut[2] = 2 * (y * z + w * x);
    fwdOut[0] = -(2 * (x * z + w * y));
    fwdOut[1] = -(2 * (y * z - w * x));
    fwdOut[2] = -(1 - 2 * (x * x + y * y));
    return true;
  }

  function applyRendererQuality() {
    renderer.setPixelRatio(Math.min(pixelRatio(), qualityState.pixelRatioCap));
    if (renderer.shadowMap) renderer.shadowMap.enabled = qualityState.shadows;
    if (renderer.shadowMap && THREE.PCFSoftShadowMap !== undefined) renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    if (THREE.ACESFilmicToneMapping !== undefined) renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = qualityState.exposure;
  }

  const onContextLost = (event) => {
    event?.preventDefault?.();
    contextLost = true;
  };
  function rebindFxDepth() {
    if (!postFx || !volumetricFx) return;
    const fxSize = postFx.getFxSize();
    const depthTex = postFx.getDepthTexture();
    volumetricFx.rebindDepth(depthTex, fxSize.width, fxSize.height);
    volumetricFx.setFxSceneActive(!postFx.isBypassed() && depthTex !== null);
  }

  const onContextRestored = () => {
    contextLost = false;
    applyRendererQuality();
    earthSky.onContextRestored?.(renderer);
    postFx?.onContextRestored?.();
    rebindFxDepth();
  };
  if (canvas?.addEventListener) {
    canvas.addEventListener('webglcontextlost', onContextLost, false);
    canvas.addEventListener('webglcontextrestored', onContextRestored, false);
  }

  function currentCameraAltitudeM() {
    const o = origin.origin;
    const p = camera.position;
    const camEciX = o[0] + p.x;
    const camEciY = o[1] - p.z;
    const camEciZ = o[2] + p.y;
    // Height above the WGS84 ellipsoid (unchanged by Earth's z rotation, so ECI works directly).
    return ecefToGeodetic([0, 0, 0], [camEciX, camEciY, camEciZ])[2];
  }

  function renderFrame() {
    if (contextLost) return;
    const planetMode = planetView.viewMode === 'planet';
    if (volumetricFx && postFx && !planetMode && !postFx.isBypassed()) {
      postFx.beginScene(renderer);
      renderer.render(scene, camera);
      if (postFx.beginFx(renderer)) {
        const autoClear = renderer.autoClear;
        renderer.autoClear = false;
        try {
          renderer.render(fxScene, camera);
        } finally {
          renderer.autoClear = autoClear;
        }
      }
      postFx.endAndPresent(renderer, {
        exposure: renderer.toneMappingExposure,
        bloomStrength: 0.35,
        heatHazeCenter: lastHeatHazeCenter,
        heatHazeStrength: lastHeatHazeStrength,
        timeS: lastTimeS,
      });
      return;
    }
    renderer.render(scene, camera);
  }

  function resolveFocusSite() {
    if (!focusSiteId || !sites || typeof sites.get !== 'function') return null;
    if (typeof sites.has === 'function' && !sites.has(focusSiteId)) return null;
    try {
      return sites.get(focusSiteId);
    } catch (error) {
      return null;
    }
  }

  function focusBody(sim) {
    if (focusBodyId) {
      const body = sim.state.bodies.get(focusBodyId);
      if (body) return body;
    }
    const first = sim.state.bodies.values().next().value ?? null;
    focusBodyId = first?.id ?? null;
    return first;
  }

  /**
   * Update every render subsystem and draw one frame.
   * @param {object} sim
   * @param {object} session
   * @returns {{bodiesRendered:number, meshCount:number, quality:string, focusBodyId:string|null, originAltitudeM:number}}
   */
  function setLayerVisible(layer, visible) {
    if (!layer) return;
    if (layer.group && 'visible' in layer.group) layer.group.visible = visible;
    if (typeof layer.setLayerVisible === 'function') layer.setLayerVisible(visible);
  }

  function applyLayerVisibility(planetMode) {
    const visible = !planetMode;
    setLayerVisible(vehicles, visible);
    if (volumetricFx) {
      plumes.setLayerVisible(false);
      volumetricFx.setLayerVisible(visible);
    } else {
      setLayerVisible(plumes, visible);
    }
    setLayerVisible(scenery, visible);
    setLayerVisible(overlaysMgr, visible);
    if (renderer.shadowMap) renderer.shadowMap.enabled = visible && Boolean(qualityState.shadows);
  }

  function frameDeltaS(now) {
    if (lastSyncMs === null) {
      lastSyncMs = now;
      return DEFAULT_FRAME_DT_S;
    }
    const dt = Math.min(Math.max((now - lastSyncMs) / 1000, 0), MAX_FRAME_DT_S);
    lastSyncMs = now;
    return dt > 0 ? dt : DEFAULT_FRAME_DT_S;
  }

  function sync(sim, session, frameOptions = {}) {
    if (!sim?.state?.bodies) throw new TypeError('renderEngine.sync: pass a simulation');
    const body = focusBody(sim);
    const site = resolveFocusSite();
    const planetMode = planetView.viewMode === 'planet';
    const now = nowMs();
    const sessionScale = session && isNumber(session.timeScale) ? session.timeScale : 1;
    const frameOptionsRecord = frameOptions && typeof frameOptions === 'object' ? frameOptions : {};
    const timeScale = isNumber(frameOptionsRecord.timeScale) ? frameOptionsRecord.timeScale : sessionScale;
    const dtS = isNumber(frameOptionsRecord.dtS) ? frameOptionsRecord.dtS : frameDeltaS(now);
    const interpAccS = isNumber(frameOptionsRecord.interpAccS) ? Math.max(0, frameOptionsRecord.interpAccS) : 0;
    const acousticShakeLevel = isNumber(frameOptionsRecord.acousticShakeLevel) ? frameOptionsRecord.acousticShakeLevel : 0;
    const reducedMotion = frameOptionsRecord.reducedMotion === true;
    const timeS = isNumber(frameOptionsRecord.timeS) ? frameOptionsRecord.timeS : 0;
    const cityGain = isNumber(frameOptionsRecord.cityGain) ? frameOptionsRecord.cityGain : 1;
    const vehicleHeightM = isNumber(frameOptionsRecord.vehicleHeightM) ? frameOptionsRecord.vehicleHeightM : 70;
    if (!body && !site) {
      applyLayerVisibility(planetMode);
      renderFrame();
      return getStats();
    }
    const theta = earthRotationAngle(sim.state.tick ?? 0, sim.state.theta0 ?? 0);
    lastTheta = theta;
    let focusAnchor = body;
    if (site) {
      _focusSiteEnu[0] = 0;
      _focusSiteEnu[1] = 0;
      _focusSiteEnu[2] = Number.isFinite(site.supportAltM) ? site.supportAltM : 0;
      siteToEci(_focusSiteEci, site.frame, _focusSiteEnu, theta);
      origin.setOrigin(_focusSiteEci);
      focusAnchor = _focusSiteAnchor;
    } else {
      _focusBodyInterpEci[0] = body.r[0];
      _focusBodyInterpEci[1] = body.r[1];
      _focusBodyInterpEci[2] = body.r[2];
      origin.setOrigin(addRenderInterp(_focusBodyInterpEci, body, interpAccS));
    }
    const cameraOptions = site
      ? { focusSite: site, theta, interpAccS, dtS, acousticShakeLevel, reducedMotion, timeS }
      : { interpAccS, dtS, acousticShakeLevel, reducedMotion, timeS };
    applyLayerVisibility(planetMode);
    if (planetMode) {
      // Lightweight planet fast-path: skip heavy vehicle/plume/scenery/overlay updates and shadow
      // maps while still refreshing the globe, cameras, orbital paths, markers and body blips.
      lastStats = { bodiesRendered: sim.state.bodies.size, meshCount: 0 };
      cameraRig.update(sim, body, cameraOptions);
      const cameraAltitudeM = currentCameraAltitudeM();
      earthSky.update(sim, focusAnchor, origin, {
        planetMode: true,
        cameraAltitudeM,
        camera,
        renderer,
        dtS,
        timeScale,
        nowMs: now,
        cityGain,
        vehicleHeightM,
        sunE: frameOptionsRecord.sunE,
      });
      planetView.update(sim, body, origin, cameraRig.distance, { camera, theta, commandedId: session?.activeBodyId });
      renderFrame();
      return getStats();
    }
    lastStats = vehicles.sync(sim, session, origin, interpAccS);
    if (lastStats.meshCount !== lastPatchedMeshCount) {
      earthSky.patchAtmosphereMaterials?.();
      lastPatchedMeshCount = lastStats.meshCount;
    }
    if (volumetricFx) plumes.setLayerVisible(false);
    else plumes.sync(sim, session, vehicles);
    cameraRig.update(sim, body, cameraOptions);
    const cameraAltitudeM = currentCameraAltitudeM();
    const skyState = earthSky.update(sim, focusAnchor, origin, {
      planetMode: false,
      cameraAltitudeM,
      camera,
      renderer,
      dtS,
      timeScale,
      nowMs: now,
      cityGain,
      vehicleHeightM,
      sunE: frameOptionsRecord.sunE,
    });
    scenery.update(sim, focusAnchor, origin, { dayFactor: skyState?.dayFactor });
    overlaysMgr.update({ sim, body, session, origin });
    planetView.update(sim, body, origin, cameraRig.distance, { camera, theta, commandedId: session?.activeBodyId });
    lastTimeS = timeS;
    if (volumetricFx) {
      volumetricFx.update({
        sim,
        session,
        origin,
        vehicles,
        camera,
        renderer,
        theta,
        dtS,
        interpAccS,
        focusBodyId,
      });
    }
    let firingThrust = 0;
    if (volumetricFx && focusBodyId) {
      const clusterState = volumetricFx.getClusterState?.(focusBodyId);
      if (clusterState && clusterState.activeEngines > 0 && isNumber(clusterState.maxThrottle)) {
        firingThrust = Math.max(0, clusterState.maxThrottle);
      }
    }
    const plumeOrigin = (volumetricFx && focusBodyId)
      ? volumetricFx.clusters?.get?.(focusBodyId)?.plumeOriginRender ?? null
      : null;
    const projected = plumeOrigin
      ? projectRenderPosToScreen(plumeOrigin, focusBodyId)
      : (focusBodyId ? projectBodyToScreen(sim, focusBodyId) : null);
    if (projected) {
      const screenX = projected.onScreen ? projected.nx : projected.edgeNx;
      const screenY = projected.onScreen ? projected.ny : projected.edgeNy;
      lastHeatHazeCenter[0] = Math.max(0, Math.min(1, screenX));
      lastHeatHazeCenter[1] = Math.max(0, Math.min(1, 1 - screenY));
      lastHeatHazeStrength = (projected.onScreen && firingThrust > 0.01)
        ? 0.16 * Math.min(1, firingThrust)
        : 0;
    } else {
      lastHeatHazeCenter[0] = 0.5;
      lastHeatHazeCenter[1] = 0.5;
      lastHeatHazeStrength = 0;
    }
    renderFrame();
    return getStats();
  }

  function setFocusBody(bodyId) {
    focusBodyId = bodyId ?? null;
    if (focusBodyId !== null) focusSiteId = null;
    return focusBodyId;
  }

  function setFocusSite(siteId) {
    const normalized = siteId === null || siteId === undefined || siteId === '' ? null : String(siteId);
    focusSiteId = normalized && sites?.has && !sites.has(normalized) ? null : normalized;
    return focusSiteId;
  }

  function getFocusSite() {
    return resolveFocusSite();
  }

  function setQuality(presetOrOverrides) {
    qualityState = resolveQuality(presetOrOverrides);
    applyRendererQuality();
    if (renderer.shadowMap) renderer.shadowMap.enabled = Boolean(qualityState.shadows) && planetView.viewMode !== 'planet';
    earthSky.setQuality(qualityState);
    plumes.setQuality(volumetricFx ? { ...qualityState, plumes: false } : qualityState);
    scenery.setQuality(qualityState);
    vehicles.setWireframe(Boolean(overlaysMgr.flags.wireframe));
    vehicles.setDetailLevel(qualityState);
    vehicles.setShadows(Boolean(qualityState.shadows));
    if (postFx) {
      postFx.setTier(qualityState.preset);
      const bufferSize = drawingBufferSize();
      postFx.setSize(bufferSize.width, bufferSize.height);
    }
    if (volumetricFx) volumetricFx.setTier(qualityState.preset);
    lastPatchedMeshCount = -1;
    rebindFxDepth();
    return qualityState;
  }

  function setOverlays(flags = {}) {
    overlaysMgr.setFlags(flags);
    if (typeof flags.wireframe === 'boolean') vehicles.setWireframe(flags.wireframe);
    return { ...overlaysMgr.flags };
  }

  function resize(newWidth, newHeight) {
    const w = Math.max(1, Math.floor(isNumber(newWidth) ? newWidth : width));
    const h = Math.max(1, Math.floor(isNumber(newHeight) ? newHeight : height));
    width = w;
    height = h;
    renderer.setSize(w, h, false);
    camera.aspect = w / h;
    camera.updateProjectionMatrix?.();
    if (postFx) {
      const bufferSize = drawingBufferSize();
      postFx.setSize(bufferSize.width, bufferSize.height);
    }
    rebindFxDepth();
    return { width: w, height: h };
  }

  function setCameraMode(mode, options = {}) {
    return cameraRig.setMode(mode, options);
  }

  function getCameraMode() {
    return cameraRig.mode;
  }

  function setViewpoint(id) {
    return cameraRig.setViewpoint(id);
  }

  function getViewpoint() {
    return cameraRig.getViewpoint();
  }

  function listViewpoints() {
    return cameraRig.listViewpoints();
  }

  function getAudioListenerState() {
    return cameraRig.getAudioListenerState();
  }

  function setViewMode(mode) {
    const next = cameraRig.setViewMode(mode);
    planetView.setViewMode(next);
    applyLayerVisibility(next === 'planet');
    return next;
  }

  function getViewMode() {
    return planetView.viewMode;
  }

  function getOrbitElements(bodyId) {
    return planetView.getOrbitElements(bodyId);
  }

  /** Step the orbit-rig distance multiplicatively (0.8 zooms in, 1.25 zooms out). */
  function zoomBy(factor = 0.8) {
    if (!isNumber(factor) || factor <= 0) return cameraRig.distance;
    const next = cameraRig.distance * Math.max(0.05, Math.min(20, factor));
    return cameraRig.setDistance(next);
  }

  function setLocalSolarHour(hour) {
    return earthSky.setLocalSolarHour(hour);
  }

  function getLocalSolarHour() {
    return earthSky.getLocalSolarHour();
  }

  function setOrbitVisible(visible) {
    return planetView.setOrbitVisible(visible);
  }

  function setTrailsVisible(visible) {
    return planetView.setTrailsVisible(visible);
  }

  function setSceneryOptions(patch) {
    return scenery.setOptions(patch);
  }

  function getSceneryOptions() {
    return scenery.getOptions();
  }

  function getStats() {
    const norm = Math.hypot(origin.origin[0], origin.origin[1], origin.origin[2]);
    const orbit = focusBodyId ? planetView.getOrbitElements(focusBodyId) : null;
    return {
      bodiesRendered: lastStats.bodiesRendered,
      meshCount: lastStats.meshCount,
      quality: qualityState.preset,
      focusBodyId,
      focusSiteId,
      originAltitudeM: norm - EARTH.a,
      cameraMode: cameraRig.mode,
      viewMode: planetView.viewMode,
      lightweightPlanetActive: planetView.viewMode === 'planet',
      orbitKind: orbit?.kind ?? null,
      scenerySites: scenery.listSiteIds().length,
    };
  }

  function getCameraHeadingDeg() {
    const o = origin.origin;
    if (Math.hypot(o[0], o[1], o[2]) < 1) return 0;
    readCameraBasis(_camRight, _camUp, _camFwd);
    origin.localEnuRender(_enuEast, _enuNorth, _enuUp, o, lastTheta);
    let e = _camFwd[0] * _enuEast[0] + _camFwd[1] * _enuEast[1] + _camFwd[2] * _enuEast[2];
    let n = _camFwd[0] * _enuNorth[0] + _camFwd[1] * _enuNorth[1] + _camFwd[2] * _enuNorth[2];
    if (Math.hypot(e, n) < 1e-4) {
      e = _camUp[0] * _enuEast[0] + _camUp[1] * _enuEast[1] + _camUp[2] * _enuEast[2];
      n = _camUp[0] * _enuNorth[0] + _camUp[1] * _enuNorth[1] + _camUp[2] * _enuNorth[2];
    }
    if (!Number.isFinite(e) || !Number.isFinite(n) || (e === 0 && n === 0)) return 0;
    const deg = (Math.atan2(e, n) * 180) / Math.PI;
    return ((deg % 360) + 360) % 360;
  }

  function projectRenderPosToScreen(renderPos, bodyId = null) {
    if (!renderPos) return null;
    const dx = renderPos[0] - camera.position.x;
    const dy = renderPos[1] - camera.position.y;
    const dz = renderPos[2] - camera.position.z;
    const distanceM = Math.hypot(dx, dy, dz);
    readCameraBasis(_camRight, _camUp, _camFwd);
    const viewX = dx * _camRight[0] + dy * _camRight[1] + dz * _camRight[2];
    const viewY = dx * _camUp[0] + dy * _camUp[1] + dz * _camUp[2];
    const viewZ = dx * _camFwd[0] + dy * _camFwd[1] + dz * _camFwd[2];
    const fovDeg = isNumber(camera.fov) && camera.fov > 1 ? camera.fov : CAMERA_FOV_DEG;
    const aspect = isNumber(camera.aspect) && camera.aspect > 0.05 ? camera.aspect : 1;
    const tanHalfFov = Math.tan((fovDeg * Math.PI) / 360);
    const inFront = viewZ > 1e-3;
    let onScreen = false;
    let nx = 0.5;
    let ny = 0.5;
    let dirX = viewX;
    let dirY = -viewY;
    if (inFront) {
      const ndcX = viewX / (viewZ * tanHalfFov * aspect);
      const ndcY = viewY / (viewZ * tanHalfFov);
      onScreen = Math.abs(ndcX) <= 0.94 && Math.abs(ndcY) <= 0.90;
      nx = ndcX * 0.5 + 0.5;
      ny = -ndcY * 0.5 + 0.5;
      dirX = ndcX;
      dirY = -ndcY;
    }
    const mag = Math.hypot(dirX, dirY);
    if (mag < 1e-6) { dirX = 0; dirY = 1; } else { dirX /= mag; dirY /= mag; }
    const minX = 0.06;
    const maxX = 0.94;
    const minY = 0.14;
    const maxY = 0.86;
    const sX = dirX > 1e-6 ? (maxX - 0.5) / dirX : (dirX < -1e-6 ? (minX - 0.5) / dirX : 1e9);
    const sY = dirY > 1e-6 ? (maxY - 0.5) / dirY : (dirY < -1e-6 ? (minY - 0.5) / dirY : 1e9);
    const sEdge = Math.min(sX, sY);
    const edgeNx = Math.max(minX, Math.min(maxX, 0.5 + dirX * sEdge));
    const edgeNy = Math.max(minY, Math.min(maxY, 0.5 + dirY * sEdge));
    const angleRad = Math.atan2(dirY, dirX);
    return {
      bodyId,
      onScreen,
      inFront,
      nx,
      ny,
      edgeNx,
      edgeNy,
      angleRad,
      distanceM,
    };
  }

  function projectBodyToScreen(sim, bodyId) {
    if (!sim?.state?.bodies || !bodyId) return null;
    const body = sim.state.bodies.get(bodyId);
    if (!body?.r) return null;
    origin.eciToRenderPos(_projPos, body.r);
    return projectRenderPosToScreen(_projPos, body.id);
  }



  function dispose() {
    if (canvas?.removeEventListener) {
      canvas.removeEventListener('webglcontextlost', onContextLost);
      canvas.removeEventListener('webglcontextrestored', onContextRestored);
    }
    cameraRig.dispose();
    planetView.dispose();
    scenery.dispose();
    overlaysMgr.dispose();
    volumetricFx?.dispose?.();
    postFx?.dispose?.();
    plumes.dispose();
    vehicles.disposeAll();
    earthSky.dispose();
    envRenderTarget?.dispose?.();
    renderer.dispose?.();
  }

  return {
    renderer,
    scene,
    camera,
    origin,
    vehicles,
    plumes,
    postFx,
    groundFx,
    fxScene,
    cinematicFxMode: effectiveCinematicFxMode,
    volumetricFx,
    earthSky,
    atmoUniforms: earthSky?.atmoUniforms ?? null,
    atmosphereMode: earthSky?.atmosphereMode ?? atmosphereMode,
    ephemeris: resolvedEphemeris,
    overlays: overlaysMgr,
    cameraRig,
    planetView,
    scenery,
    get quality() { return qualityState; },
    get contextLost() { return contextLost; },
    cameraState,
    get focusSiteId() { return focusSiteId; },
    sync,
    setFocusBody,
    setFocusSite,
    getFocusSite,
    setQuality,
    setOverlays,
    setCameraMode,
    getCameraMode,
    setViewpoint,
    getViewpoint,
    listViewpoints,
    getAudioListenerState,
    setViewMode,
    getViewMode,
    getOrbitElements,
    setSceneryOptions,
    getSceneryOptions,
    zoomBy,
    setLocalSolarHour,
    getLocalSolarHour,
    setOrbitVisible,
    setTrailsVisible,
    resize,
    getStats,
    getCameraHeadingDeg,
    projectBodyToScreen,
    dispose,
  };
}
