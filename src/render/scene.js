// Render world assembly (S16/S17, Plan §9.2/§9.3): scene, camera, floating origin, fleet, Earth,
// sky, ocean, camera rigs, planet view, quality presets and the frame loop.
//
// This module is the only place that knows how the pieces fit together. `createRenderWorld` builds
// the scene graph without a renderer, so it runs in Node tests; `createRenderer` and
// `startRenderLoop` are the browser entry points, and they keep no simulation state.
//
// Time: the render loop receives a wall-clock timestamp for animation only. Simulation time comes
// from the caller's `sync({ tick })`; nothing in the render path advances physics.

import * as THREE from 'three';
import { createEphemeris } from '../world/ephemeris.js';
import { createFloatingOrigin, focusPointOf } from './floating-origin.js';
import { applyQualityToRenderer, pixelRatioFor, resolveQuality } from './quality.js';
import { createFleetView } from './vehicle-view.js';
import { createEarthView, createOceanView } from './earth.js';
import { createSkyView } from './sky.js';
import { CAMERA_RIG_IDS, applyCameraPose, rigPose } from './camera-rigs.js';
import { createPlanetView } from './planet-view.js';

export const DEFAULT_FOV_DEG = 50;
export const CAMERA_NEAR_M = 0.5;
// Far enough for a surface focus and for the planet view zoomed out past the Moon's distance; the
// renderer uses a logarithmic depth buffer so a 70 m vehicle and a 6,400 km planet share the frustum.
export const CAMERA_FAR_M = 5e8;

/**
 * Build the render world (no WebGL context needed).
 * @param {{quality?: string|object, earthTexture?: object|null, ephemeris?: object}} [options]
 */
export function createRenderWorld({ quality = 'low', earthTexture = null, ephemeris = createEphemeris() } = {}) {
  const preset = typeof quality === 'string' ? resolveQuality(quality) : quality;
  const scene = new THREE.Scene();
  scene.background = new THREE.Color(0x02040a);
  const camera = new THREE.PerspectiveCamera(DEFAULT_FOV_DEG, 1, CAMERA_NEAR_M, CAMERA_FAR_M);
  camera.position.set(0, -140, 40);
  camera.lookAt(0, 0, 30);

  const origin = createFloatingOrigin();
  const fleet = createFleetView(scene, { quality: preset });
  const earth = createEarthView({ quality: preset, texture: earthTexture });
  const ocean = createOceanView({ quality: preset });
  const sky = createSkyView({ quality: preset });
  const planet = createPlanetView(scene, { quality: preset });
  scene.add(earth.object, ocean.object, sky.object);

  let bodies = new Map();
  let focusId = null;
  let rigId = null;
  let rigOptions = {};
  let cameraContext = {};

  const world = {
    scene,
    camera,
    preset,
    ephemeris,
    origin,
    fleet,
    earth,
    ocean,
    sky,
    planet,
    get bodies() { return bodies; },
    get focusBodyId() { return focusId; },
    get cameraRig() { return rigId; },

    /**
     * Update the render graph from simulation state.
     * @param {{bodies?: Map, focusBodyId?: string|null, tick?: number, flows?: Object|null, camera?: object|null}} state
     */
    sync({ bodies: nextBodies = null, focusBodyId = null, tick = 0, flows = null, camera: activeCamera = null } = {}) {
      if (nextBodies) bodies = nextBodies;
      if (bodies.size === 0) return null;
      if (focusBodyId !== null) {
        if (!bodies.has(focusBodyId)) throw new RangeError(`renderWorld.sync: no body "${focusBodyId}" to focus on`);
        focusId = focusBodyId;
      } else if (focusId === null || !bodies.has(focusId)) {
        focusId = bodies.keys().next().value;
      }
      origin.setFocus(focusPointOf(bodies, focusId));
      fleet.sync(bodies, origin);
      const skyInfo = sky.update(ephemeris, tick);
      earth.update(origin.focus, sky.sunDirection);
      ocean.update(origin.focus);
      if (flows) fleet.setFlows(flows);
      if (rigId !== null) world.updateCamera({ ...cameraContext, bodies, focusBodyId: focusId, tick });
      const renderCamera = activeCamera ?? (rigId === null ? null : world.camera);
      if (renderCamera) sky.faceCamera(renderCamera);
      if (planet.visible) planet.sync({ bodies, origin, tick, viewDistanceM: renderCamera?.position.length() ?? null });
      return skyInfo;
    },

    /**
     * Activate a camera rig (one of CAMERA_RIG_IDS) or clear it with null. The rig is applied on
     * every `sync` and can also be applied directly with `updateCamera`.
     */
    setCameraRig(id, options = {}) {
      if (id === null || id === undefined) {
        rigId = null;
        return world;
      }
      if (!CAMERA_RIG_IDS.includes(id)) {
        throw new RangeError(`renderWorld.setCameraRig: unknown rig "${String(id)}"; known: ${CAMERA_RIG_IDS.join(', ')}`);
      }
      if (options === null || typeof options !== 'object') throw new TypeError('renderWorld.setCameraRig: options must be an object');
      rigId = id;
      rigOptions = { ...options };
      return world;
    },

    /** Clear the active rig (the caller then places the camera itself, e.g. from local view). */
    clearCameraRig() {
      rigId = null;
      return world;
    },

    /**
     * Context carried into every rig pose: usually `{ site }` from `siteFrameAtEci` for the ground
     * rigs, plus optional `targetBody`, `free`, `timeS`.
     */
    setCameraContext(context = {}) {
      if (context === null || typeof context !== 'object') throw new TypeError('renderWorld.setCameraContext: context must be an object');
      cameraContext = { ...context };
      return world;
    },

    /** Compute and apply the active rig's pose now (also done by `sync`). */
    updateCamera(context = {}) {
      if (rigId === null) throw new Error('renderWorld.updateCamera: no camera rig is active (call setCameraRig)');
      const { options: callOptions = null, ...rigContext } = context;
      const body = rigContext.body ?? bodies.get(focusId);
      if (!body) throw new RangeError('renderWorld.updateCamera: no focused body');
      const pose = rigPose(rigId, {
        focus: origin.focus,
        body,
        bodies,
        focusBodyId: focusId,
        ...cameraContext,
        ...rigContext,
      }, { ...rigOptions, ...(callOptions ?? {}) });
      applyCameraPose(camera, pose);
      return pose;
    },

    /** Resize the viewport (camera aspect + renderer drawing buffer). */
    resize(width, height, renderer = null) {
      if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
        throw new RangeError('renderWorld.resize: width and height must be finite and > 0');
      }
      camera.aspect = width / height;
      camera.updateProjectionMatrix();
      if (renderer) renderer.setSize(width, height, false);
      return world;
    },

    /** Points, meshes and draw-call order-independent counts for HUDs and tests. */
    describe() {
      let meshes = 0;
      let triangles = 0;
      scene.traverse((object) => {
        if (!object.isMesh) return;
        meshes += 1;
        const index = object.geometry?.getIndex?.();
        const position = object.geometry?.getAttribute?.('position');
        triangles += index ? index.count / 3 : (position?.count ?? 0) / 3;
      });
      return Object.freeze({
        meshes,
        triangles: Math.round(triangles),
        bodies: fleet.size,
        focusBodyId: focusId,
        quality: preset.id,
        cameraRig: rigId,
        planetVisible: planet.visible,
      });
    },

    dispose() {
      fleet.dispose();
      earth.dispose();
      ocean.dispose();
      sky.dispose();
      planet.dispose();
    },
  };
  return world;
}

/**
 * WebGL renderer for a canvas (browser entry point; not used by headless tests).
 * @param {{canvas: HTMLCanvasElement, quality?: string|object, devicePixelRatio?: number}} options
 */
export function createRenderer({ canvas, quality = 'low', devicePixelRatio = 1 } = {}) {
  const preset = typeof quality === 'string' ? resolveQuality(quality) : quality;
  if (!canvas) throw new TypeError('createRenderer: needs a canvas');
  const renderer = new THREE.WebGLRenderer({
    canvas,
    antialias: preset.antialias,
    powerPreference: 'high-performance',
    logarithmicDepthBuffer: true,
  });
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  const applied = applyQualityToRenderer(renderer, preset, devicePixelRatio);
  return { renderer, preset, pixelRatio: applied.pixelRatio };
}

/**
 * Start the frame loop. `onFrame({ timeS, world, camera, frames })` runs before each render.
 * The clock is animation-only: simulation ticks are advanced by the caller's onFrame.
 */
export function startRenderLoop({ renderer, world, camera = world.camera, onFrame = null, requestFrame = null } = {}) {
  if (!renderer || typeof renderer.render !== 'function') throw new TypeError('startRenderLoop: needs a renderer');
  if (!world?.scene || !camera) throw new TypeError('startRenderLoop: needs a world and a camera');
  const raf = requestFrame ?? globalThis.requestAnimationFrame;
  if (typeof raf !== 'function') throw new Error('startRenderLoop: no requestAnimationFrame (pass requestFrame)');
  let running = true;
  let frames = 0;
  let lastTimeS = null;
  const frame = (timeMs) => {
    if (!running) return;
    const timeS = timeMs / 1000;
    const dtS = lastTimeS === null ? 0 : timeS - lastTimeS;
    lastTimeS = timeS;
    onFrame?.({ timeS, dtS, world, camera, frames });
    renderer.render(world.scene, camera);
    frames += 1;
    raf(frame);
  };
  raf(frame);
  return {
    stop() { running = false; },
    get running() { return running; },
    get frames() { return frames; },
  };
}

/** Pixel ratio a preset would use, re-exported for HUDs. */
export { pixelRatioFor };
