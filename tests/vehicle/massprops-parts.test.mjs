// Integration with the real S06 structure builder and shipped F9B5 data (fairing half).
import { readFileSync } from 'node:fs';
import { test, assert } from '../harness.mjs';
import { buildStructure } from '../../src/parts/structures.js';
import { createAssembly } from '../../src/vehicle/assembly.js';
import { checkInertia, normalizeLocalProperties, structureMassProperties } from '../../src/vehicle/massprops.js';
import { axisQuat, closeArr, closeTo } from './helpers.mjs';

const data = JSON.parse(readFileSync(new URL('../../data/parts/f9b5-structures.json', import.meta.url), 'utf8'));
const fairing = data.parts.find((p) => p.id === 'f9b5-fairing-half');

test('shipped f9b5-fairing-half: ringFraction 0.5 gives an off-axis COM, not a centred full ring', () => {
  const part = buildStructure(fairing, { axialLoad: 2e6 });
  const props = structureMassProperties(part);
  assert.equal(props.sector.fraction, part.params.ringFraction);
  const local = normalizeLocalProperties(props);
  closeTo(local.mass, part.properties.mass, 1e-12);
  closeTo(local.centroid[2], part.properties.centroidZ, 1e-12);
  assert.ok(local.centroid[0] > 0.3 * part.params.radius && local.centroid[0] < part.params.radius, `COM x ${local.centroid[0]}`);
  assert.equal(local.centroid[1], 0);
  assert.ok(checkInertia(local.inertia, local.mass).ok);
  // the old axisymmetric reading would have put the COM on the axis
  assert.equal(normalizeLocalProperties(part.properties).centroid[0], 0);
});

test('two shipped fairing halves, 180 degrees apart, balance on the axis; one half does not', () => {
  const part = buildStructure(fairing, { axialLoad: 2e6 });
  const props = structureMassProperties(part);
  const asm = createAssembly({ root: { id: 'adapter', kind: 'adapter', massProperties: { mass: 0, centroidZ: 0, inertia: { Ixx: 0, Izz: 0 } }, attach: { a: { position: [0, 0, 0] }, b: { position: [0, 0, 0] } } } });
  asm.attach('adapter', 'a', { id: 'half-1', kind: 'fairing', massProperties: props });
  asm.attach('adapter', 'b', { id: 'half-2', kind: 'fairing', massProperties: props }, { rotation: [...axisQuat([0, 0, 1], Math.PI)] });
  const both = asm.massProperties();
  closeTo(both.mass, 2 * part.properties.mass, 1e-12);
  closeArr(both.centerOfMass, [0, 0, part.properties.centroidZ], 1e-12);
  const { Ixx, Izz } = part.properties.inertia;
  closeArr(both.inertia, [2 * Ixx, 0, 0, 0, 2 * Ixx, 0, 0, 0, 2 * Izz], 1e-12);
  asm.detach('half-2');
  assert.ok(asm.massProperties().centerOfMass[0] > 0.3 * part.params.radius);
});
