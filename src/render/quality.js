/**
 * S16 runtime quality presets.
 *
 * One flat record drives the renderer (pixel ratio, anti-aliasing, shadows), geometry detail
 * (Earth/rocket segments), sky density and tone mapping. Presets are plain frozen data so the later
 * mission-control room can override every knob live without rebuilding the engine.
 */

const freeze = (value) => Object.freeze({ ...value });

/** Named presets. `low` targets 60 fps on a mid-range phone. */
export const QUALITY_PRESETS = Object.freeze({
  low: freeze({
    pixelRatioCap: 1.0,
    antialias: false,
    shadows: false,
    shadowMapSize: 512,
    earthSegments: 64,
    rocketSegments: 16,
    atmosphere: true,
    plumes: true,
    starsCount: 800,
    ocean: true,
    exposure: 1.05,
    detailLevel: 'low',
    textureSize: 256,
    earthTexWidth: 512,
    clouds: true,
    machDiamonds: false,
  }),
  medium: freeze({
    pixelRatioCap: 1.5,
    antialias: true,
    shadows: true,
    shadowMapSize: 1024,
    earthSegments: 96,
    rocketSegments: 24,
    atmosphere: true,
    plumes: true,
    starsCount: 1800,
    ocean: true,
    exposure: 1.05,
    detailLevel: 'medium',
    textureSize: 512,
    earthTexWidth: 1024,
    clouds: true,
    machDiamonds: true,
  }),
  high: freeze({
    pixelRatioCap: 2.0,
    antialias: true,
    shadows: true,
    shadowMapSize: 2048,
    earthSegments: 128,
    rocketSegments: 32,
    atmosphere: true,
    plumes: true,
    starsCount: 3500,
    ocean: true,
    exposure: 1.1,
    detailLevel: 'high',
    textureSize: 1024,
    earthTexWidth: 2048,
    clouds: true,
    machDiamonds: true,
  }),
  ultra: freeze({
    pixelRatioCap: 2.5,
    antialias: true,
    shadows: true,
    shadowMapSize: 4096,
    earthSegments: 128,
    rocketSegments: 48,
    atmosphere: true,
    plumes: true,
    starsCount: 5000,
    ocean: true,
    exposure: 1.1,
    detailLevel: 'ultra',
    textureSize: 1024,
    earthTexWidth: 2048,
    clouds: true,
    machDiamonds: true,
  }),
});

export const QUALITY_NAMES = Object.freeze(Object.keys(QUALITY_PRESETS));

/**
 * Merge a named preset with per-knob overrides.
 *   resolveQuality('high')
 *   resolveQuality({ preset: 'low', shadows: true, starsCount: 1200 })
 *   resolveQuality()                       -> medium
 * @param {string|object} [presetOrOverrides]
 * @returns {Readonly<object>} preset name plus every knob
 */
export function resolveQuality(presetOrOverrides = 'medium') {
  if (presetOrOverrides === null) presetOrOverrides = 'medium';
  if (typeof presetOrOverrides === 'string') {
    const preset = QUALITY_PRESETS[presetOrOverrides];
    if (!preset) throw new RangeError(`resolveQuality: unknown preset "${presetOrOverrides}"; expected ${QUALITY_NAMES.join(', ')}`);
    return Object.freeze({ preset: presetOrOverrides, ...preset });
  }
  if (typeof presetOrOverrides !== 'object' || Array.isArray(presetOrOverrides)) {
    throw new TypeError('resolveQuality: pass a preset name or an object of overrides');
  }
  const { preset: baseName = 'medium', ...overrides } = presetOrOverrides;
  const base = QUALITY_PRESETS[baseName];
  if (!base) throw new RangeError(`resolveQuality: unknown preset "${String(baseName)}"`);
  return Object.freeze({ preset: baseName, ...base, ...overrides });
}
