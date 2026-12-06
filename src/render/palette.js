// Render palette (S16): material keys and their look. Pure data so the mapping from part material
// to a visual material can be tested without a GPU.

/** Colour and surface parameters per material key (three MeshStandardMaterial inputs). */
export const PALETTE = Object.freeze({
  carbon: Object.freeze({ color: 0x2c3136, roughness: 0.62, metalness: 0.25 }),
  metal: Object.freeze({ color: 0xd6dbe1, roughness: 0.38, metalness: 0.72 }),
  engine: Object.freeze({ color: 0x6d6862, roughness: 0.42, metalness: 0.92 }),
  fairing: Object.freeze({ color: 0xeef1f4, roughness: 0.55, metalness: 0.08 }),
  leg: Object.freeze({ color: 0x3b4045, roughness: 0.6, metalness: 0.35 }),
  fin: Object.freeze({ color: 0x9aa1a8, roughness: 0.45, metalness: 0.7 }),
  payload: Object.freeze({ color: 0xc9d2da, roughness: 0.5, metalness: 0.3 }),
  tank: Object.freeze({ color: 0xb9c0c7, roughness: 0.5, metalness: 0.6 }),
});

export const MATERIAL_KEYS = Object.freeze(Object.keys(PALETTE));

/** Material key for a part: structure material, stage role and equipment decide the look. */
export function materialKeyForPart(part) {
  if (!part) return 'metal';
  const caps = part.capabilities ?? {};
  if (caps.stage === 'fairing') return 'fairing';
  if (caps.resolvedEngine) return 'engine';
  if (caps.propellantTank) return 'tank';
  if (caps.aeroSurface?.kind === 'grid-fin') return 'fin';
  if (caps.rcsLayout) return 'metal';
  if (caps.deployable) return 'leg';
  if (part.kind === 'payload') return 'payload';
  const material = typeof part.params?.material === 'string' ? part.params.material : '';
  if (material.startsWith('carbon')) return 'carbon';
  return 'metal';
}
