// Quality presets (S16, Plan §9.2/§9.3): resolution scale, antialiasing, shadows, plume FX and
// Earth tessellation chosen together, so a phone can pick one word instead of ten flags.
//
// `pixelRatioFor` is pure: the renderer's pixel ratio is devicePixelRatio * resolutionScale,
// capped by maxPixelRatio so a 4x phone panel never renders a 4x frame. Shadow maps are sized by
// the preset and off entirely at 'low'.

export const QUALITY_PRESETS = Object.freeze({
  low: Object.freeze({
    id: 'low',
    resolutionScale: 0.75,
    maxPixelRatio: 1.5,
    antialias: false,
    shadows: false,
    shadowMapSize: 0,
    plumeFx: false,
    trailPoints: 200,
    earthSegments: 32,
    atmosphereSegments: 24,
    textureAnisotropy: 1,
  }),
  medium: Object.freeze({
    id: 'medium',
    resolutionScale: 1,
    maxPixelRatio: 2,
    antialias: true,
    shadows: true,
    shadowMapSize: 1024,
    plumeFx: true,
    trailPoints: 800,
    earthSegments: 64,
    atmosphereSegments: 48,
    textureAnisotropy: 4,
  }),
  high: Object.freeze({
    id: 'high',
    resolutionScale: 1,
    maxPixelRatio: 3,
    antialias: true,
    shadows: true,
    shadowMapSize: 2048,
    plumeFx: true,
    trailPoints: 2000,
    earthSegments: 96,
    atmosphereSegments: 64,
    textureAnisotropy: 8,
  }),
});

export const QUALITY_IDS = Object.freeze(Object.keys(QUALITY_PRESETS));

export class QualityError extends Error {
  constructor(message) {
    super(`quality: ${message}`);
    this.name = 'QualityError';
  }
}

/** A frozen preset by id. */
export function resolveQuality(id = 'low') {
  if (typeof id !== 'string' || !Object.hasOwn(QUALITY_PRESETS, id)) {
    throw new QualityError(`unknown preset "${String(id)}"; known: ${QUALITY_IDS.join(', ')}`);
  }
  return QUALITY_PRESETS[id];
}

/**
 * Renderer pixel ratio for a preset.
 * @param {object} preset   from resolveQuality
 * @param {number} [devicePixelRatio=1]  window.devicePixelRatio (injected for tests)
 */
export function pixelRatioFor(preset, devicePixelRatio = 1) {
  if (!preset || typeof preset.resolutionScale !== 'number') throw new QualityError('pixelRatioFor needs a preset');
  if (typeof devicePixelRatio !== 'number' || !Number.isFinite(devicePixelRatio) || devicePixelRatio <= 0) {
    throw new QualityError(`devicePixelRatio must be a finite number > 0, got ${String(devicePixelRatio)}`);
  }
  return Math.min(devicePixelRatio * preset.resolutionScale, preset.maxPixelRatio);
}

/**
 * Apply a preset to a THREE.WebGLRenderer (or any object with the same three methods).
 * Kept duck-typed so the render core has no hard dependency on a live WebGL context.
 * @returns {{pixelRatio:number, shadows:boolean}}
 */
export function applyQualityToRenderer(renderer, preset, devicePixelRatio = 1) {
  if (!renderer || typeof renderer.setPixelRatio !== 'function') throw new QualityError('applyQualityToRenderer needs a renderer');
  const pixelRatio = pixelRatioFor(preset, devicePixelRatio);
  renderer.setPixelRatio(pixelRatio);
  if (renderer.shadowMap) {
    renderer.shadowMap.enabled = preset.shadows;
    // PCFSoftShadowMap is 2 in THREE; the caller may pass the map type in instead.
    if (preset.shadows && renderer.shadowMap.type === 0) renderer.shadowMap.type = 2;
  }
  return { pixelRatio, shadows: preset.shadows };
}
