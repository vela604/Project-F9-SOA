// Render palette (S16): material keys and their look. Pure data so the mapping from part material
// to a visual material can be tested without a GPU.

/** Colour and surface parameters per material key (three MeshStandardMaterial inputs). */
// Falcon 9 look: a white painted body and fairing over Al-Li tankage, a black composite
// interstage and landing legs, and dark engine bells. Internal tank domes are not drawn at all, so
// the body reads as one smooth vehicle rather than a stack of separate tanks.
export const PALETTE = Object.freeze({
  carbon: Object.freeze({ color: 0x1c2025, roughness: 0.58, metalness: 0.22 }),
  metal: Object.freeze({ color: 0xe7ebef, roughness: 0.5, metalness: 0.08 }),
  engine: Object.freeze({ color: 0x4c4b4a, roughness: 0.46, metalness: 0.86 }),
  fairing: Object.freeze({ color: 0xf2f4f6, roughness: 0.5, metalness: 0.04 }),
  leg: Object.freeze({ color: 0x24282c, roughness: 0.62, metalness: 0.28 }),
  fin: Object.freeze({ color: 0x8d949b, roughness: 0.44, metalness: 0.72 }),
  payload: Object.freeze({ color: 0xc2cad2, roughness: 0.52, metalness: 0.25 }),
  tank: Object.freeze({ color: 0xe7ebef, roughness: 0.5, metalness: 0.08 }),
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
