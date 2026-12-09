/**
 * S16 master render engine.
 *
 * Wires the floating origin, vehicle meshes, plumes, Earth/sky and debug overlays into one Three.js
 * renderer with a simple built-in chase/orbit camera (the full nine-camera rig arrives in S17).
 *
 * Three.js is injected exactly once here; every child module receives the same namespace. That is
 * what lets `tests/render/s16.test.mjs` exercise the whole engine with a zero-dependency stub.
 *
 * The engine is deliberately read-only with respect to `sim.state`: it samples bodies, sessions and
 * the ephemeris, and never writes simulation fields.
 */

import { EARTH } from '../config/constants.js';
import { rootPositionEci } from '../sim/state.js';
import { createEphemeris } from '../world/ephemeris.js';
import { createFloatingOrigin } from './floating-origin.js';
import { resolveQuality } from './quality.js';
import { createVehicleMeshManager } from './vehicle-mesh.js';
import { createPlumeManager } from './plume.js';
import { createEarthSky } from './earth-sky.js';
import { createDebugOverlays } from './debug-overlays.js';

const CAMERA_FOV_DEG = 55;
const CAMERA_NEAR_M = 0.2;
const CAMERA_FAR_M = 5e8;
const DEFAULT_DISTANCE_M = 170;
const MIN_DISTANCE_M = 8;
const MAX_DISTANCE_M = 5e7;
const BACKGROUND = 0x05070a;

const isNumber = (x) => typeof x === 'number' && Number.isFinite(x);

function pixelRatio() {
  return typeof devicePixelRatio === 'number' && devicePixelRatio > 0 ? devicePixelRatio : 1;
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
 */
export function createRenderEngine({ THREE, canvas = null, quality = 'medium', overlays = {}, ephemeris = null, sites = null, earthTextureUrl = null } = {}) {
  if (!THREE) throw new TypeError('createRenderEngine: THREE must be injected');
  if (typeof THREE.WebGLRenderer !== 'function') throw new TypeError('createRenderEngine: the injected THREE has no WebGLRenderer');

  let qualityState = resolveQuality(quality);
  const scene = new THREE.Scene();
  if (THREE.Color) scene.background = new THREE.Color(BACKGROUND);
  const camera = new THREE.PerspectiveCamera(CAMERA_FOV_DEG, 1, CAMERA_NEAR_M, CAMERA_FAR_M);
  const origin = createFloatingOrigin();

  const width = canvas?.clientWidth || canvas?.width || 1;
  const height = canvas?.clientHeight || canvas?.height || 1;
  const renderer = new THREE.WebGLRenderer({
    canvas,
    antialias: qualityState.antialias,
    logarithmicDepthBuffer: true,
    powerPreference: 'high-performance',
  });
  renderer.setPixelRatio(Math.min(pixelRatio(), qualityState.pixelRatioCap));
  renderer.setSize(width, height, false);
  applyRendererQuality();

  const vehicles = createVehicleMeshManager({ THREE, scene, segments: qualityState.rocketSegments });
  const plumes = createPlumeManager({ THREE, segments: qualityState.rocketSegments });
  const earthSky = createEarthSky({
    THREE,
    scene,
    quality: qualityState,
    ephemeris: ephemeris ?? createEphemeris(),
    sites,
    earthTextureUrl,
  });
  const overlaysMgr = createDebugOverlays({ THREE, scene });
  if (overlays && typeof overlays === 'object') overlaysMgr.setFlags(overlays);

  const cameraState = { yaw: 0.65, pitch: 0.22, distance: DEFAULT_DISTANCE_M };
  let focusBodyId = null;
  let lastStats = { bodiesRendered: 0, meshCount: 0 };

  const _root = new Float64Array(3);
  const _target = new Float64Array(3);

  function applyRendererQuality() {
    renderer.setPixelRatio(Math.min(pixelRatio(), qualityState.pixelRatioCap));
    if (renderer.shadowMap) renderer.shadowMap.enabled = qualityState.shadows;
    if (renderer.shadowMap && THREE.PCFSoftShadowMap !== undefined) renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    if (THREE.ACESFilmicToneMapping !== undefined) renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = qualityState.exposure;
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

  function updateCamera(body) {
    if (!body) return;
    if (body.assembly) rootPositionEci(_root, body);
    else {
      _root[0] = body.r[0];
      _root[1] = body.r[1];
      _root[2] = body.r[2];
    }
    origin.eciToRenderPos(_target, _root);
    const cosPitch = Math.cos(cameraState.pitch);
    camera.position.set(
      _target[0] + cameraState.distance * cosPitch * Math.sin(cameraState.yaw),
      _target[1] + cameraState.distance * Math.sin(cameraState.pitch),
      _target[2] + cameraState.distance * cosPitch * Math.cos(cameraState.yaw),
    );
    camera.lookAt(_target[0], _target[1], _target[2]);
  }

  /**
   * Update every render subsystem and draw one frame.
   * @param {object} sim
   * @param {object} session
   * @returns {{bodiesRendered:number, meshCount:number, quality:string, focusBodyId:string|null, originAltitudeM:number}}
   */
  function sync(sim, session) {
    if (!sim?.state?.bodies) throw new TypeError('renderEngine.sync: pass a simulation');
    const body = focusBody(sim);
    if (!body) {
      renderer.render(scene, camera);
      return getStats();
    }
    origin.setOrigin(body.r);
    lastStats = vehicles.sync(sim, session, origin);
    plumes.sync(sim, session, vehicles);
    earthSky.update(sim, body, origin);
    overlaysMgr.update({ body, session, origin });
    updateCamera(body);
    renderer.render(scene, camera);
    return getStats();
  }

  function setFocusBody(bodyId) {
    focusBodyId = bodyId ?? null;
    return focusBodyId;
  }

  function setQuality(presetOrOverrides) {
    qualityState = resolveQuality(presetOrOverrides);
    applyRendererQuality();
    earthSky.setQuality(qualityState);
    plumes.setQuality(qualityState);
    vehicles.setWireframe(Boolean(overlaysMgr.flags.wireframe));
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
    renderer.setSize(w, h, false);
    camera.aspect = w / h;
    camera.updateProjectionMatrix?.();
    return { width: w, height: h };
  }

  function getStats() {
    const norm = Math.hypot(origin.origin[0], origin.origin[1], origin.origin[2]);
    return {
      bodiesRendered: lastStats.bodiesRendered,
      meshCount: lastStats.meshCount,
      quality: qualityState.preset,
      focusBodyId,
      originAltitudeM: norm - EARTH.a,
    };
  }

  // Built-in orbit controls (S17 replaces this with the full camera rig).
  let detachControls = () => {};
  if (canvas && typeof canvas.addEventListener === 'function') {
    let dragging = false;
    let lastX = 0;
    let lastY = 0;
    const down = (event) => {
      dragging = true;
      lastX = event.clientX ?? 0;
      lastY = event.clientY ?? 0;
    };
    const move = (event) => {
      if (!dragging) return;
      const dx = (event.clientX ?? 0) - lastX;
      const dy = (event.clientY ?? 0) - lastY;
      lastX = event.clientX ?? 0;
      lastY = event.clientY ?? 0;
      cameraState.yaw -= dx * 0.005;
      cameraState.pitch = Math.max(-1.45, Math.min(1.45, cameraState.pitch + dy * 0.005));
    };
    const up = () => { dragging = false; };
    const wheel = (event) => {
      const scale = Math.exp((event.deltaY ?? 0) * 0.001);
      cameraState.distance = Math.max(MIN_DISTANCE_M, Math.min(MAX_DISTANCE_M, cameraState.distance * scale));
    };
    canvas.addEventListener('pointerdown', down);
    canvas.addEventListener('pointermove', move);
    canvas.addEventListener('pointerup', up);
    canvas.addEventListener('pointerleave', up);
    canvas.addEventListener('wheel', wheel, { passive: true });
    detachControls = () => {
      canvas.removeEventListener?.('pointerdown', down);
      canvas.removeEventListener?.('pointermove', move);
      canvas.removeEventListener?.('pointerup', up);
      canvas.removeEventListener?.('pointerleave', up);
      canvas.removeEventListener?.('wheel', wheel);
    };
  }

  function dispose() {
    detachControls();
    overlaysMgr.dispose();
    plumes.dispose();
    vehicles.disposeAll();
    earthSky.dispose();
    renderer.dispose?.();
  }

  return {
    renderer,
    scene,
    camera,
    origin,
    vehicles,
    plumes,
    earthSky,
    overlays: overlaysMgr,
    get quality() { return qualityState; },
    cameraState,
    sync,
    setFocusBody,
    setQuality,
    setOverlays,
    resize,
    getStats,
    dispose,
  };
}
