// Integration with the real S06 structure builder and shipped F9B5 data (fairing half).
import { readFileSync } from 'node:fs';
import { test, assert } from '../harness.mjs';
import { buildStructure } from '../../src/parts/structures.js';
import { createAssembly } from '../../src/vehicle/assembly.js';
import { checkInertia, normalizeLocalProperties, structureMassProperties } from '../../src/vehicle/massprops.js';
import { axisQuat, closeArr, closeTo, cloudProps } from './helpers.mjs';
import { cylinder, ogive } from '../../src/math/geometry.js';

const data = JSON.parse(readFileSync(new URL('../../data/parts/f9b5-structures.json', import.meta.url), 'utf8'));
const fairing = data.parts.find((p) => p.id === 'f9b5-fairing-half');

test('shipped f9b5-fairing-half: ringFraction 0.5 gives an off-axis COM, not a centred full ring', () => {
  const part = buildStructure(fairing, { axialLoad: 2e6 });
  const props = structureMassProperties(part);
  assert.equal(props.sector.fraction, part.params.ringFraction);
  assert.ok(Number.isFinite(props.sector.meanRadius), 'builder supplies exact mass-weighted mean radius');
  assert.ok(Number.isFinite(props.sector.radialZMoment), 'builder supplies exact radial/axial covariance');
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

// Independent midpoint surface integration and azimuthal point cloud. This deliberately does
// not call shapeShellProperties() or structureMassProperties() to calculate the reference.
function fairingReferenceCloud(part, definition, meridianSamples = 420, azimuthSamples = 128) {
  const v = part.params;
  const fraction = v.ringFraction;
  const dTheta = (2 * Math.PI * fraction) / azimuthSamples;
  const shapes = [
    cylinder({ radius: v.radius, length: v.cylinderLength }),
    ogive({ radius: v.radius, length: v.ogiveLength, z: v.cylinderLength }),
  ];
  const shell = [];
  let sampledShellMass = 0;
  for (const shape of shapes) {
    for (let i = 0; i < meridianSamples; i += 1) {
      const s = shape.at((i + 0.5) / meridianSamples);
      const ds = Math.hypot(s.dz, s.dr) / meridianSamples;
      for (let j = 0; j < azimuthSamples; j += 1) {
        const theta = -Math.PI * fraction + (j + 0.5) * dTheta;
        const mass = part.sizing.arealMassKgM2 * s.r * ds * dTheta;
        sampledShellMass += mass;
        shell.push({ m: mass, p: [s.r * Math.cos(theta), s.r * Math.sin(theta), s.z] });
      }
    }
  }
  const shellMassKg = part.report.layers.physical.totalKg + (part.report.layers.calibration?.residualKg ?? 0);
  const shellScale = shellMassKg / sampledShellMass;
  const cloud = shell.map(({ m, p }) => ({ m: m * shellScale, p }));

  const totalLength = v.cylinderLength + v.ogiveLength;
  for (const item of part.report.layers.subsystems.items) {
    const source = definition.structure.subsystems.find((x) => x.name === item.name);
    const radius = v.radius * (source.radiusFraction ?? 1);
    const z = (source.at ?? 0.5) * totalLength;
    for (let j = 0; j < azimuthSamples; j += 1) {
      const theta = -Math.PI * fraction + (j + 0.5) * dTheta;
      cloud.push({ m: item.massKg / azimuthSamples, p: [radius * Math.cos(theta), radius * Math.sin(theta), z] });
    }
  }

  // A part-level published-mass override uniformly rescales every represented component.
  const layeredMass = cloud.reduce((sum, item) => sum + item.m, 0);
  const scale = part.properties.mass / layeredMass;
  return cloud.map(({ m, p }) => ({ m: m * scale, p }));
}

test('shipped fairing sector moments match an independent surface/subsystem point cloud', () => {
  const cases = [
    { definition: fairing, options: {} },
    (() => {
      const definition = structuredClone(fairing);
      definition.structure.calibration.residualKg = 35;
      return {
        definition,
        options: {
          subsystemOverridesKg: { 'separation system and latches': 73 },
          massOverrideKg: 1250,
        },
      };
    })(),
  ];

  for (const { definition, options } of cases) {
    const part = buildStructure(definition, { axialLoad: 2e6 }, options);
    const local = normalizeLocalProperties(structureMassProperties(part));
    const reference = fairingReferenceCloud(part, definition);
    const expected = cloudProps(reference);
    let radialMassMoment = 0;
    let radialMassAxialMoment = 0;
    for (const { m, p } of reference) {
      const radius = Math.hypot(p[0], p[1]);
      radialMassMoment += m * radius;
      radialMassAxialMoment += m * radius * (p[2] - expected.centroid[2]);
    }
    closeTo(structureMassProperties(part).sector.meanRadius, radialMassMoment / expected.mass, 4e-4);
    closeTo(structureMassProperties(part).sector.radialZMoment, radialMassAxialMoment / expected.mass, 4e-4);
    closeTo(local.mass, expected.mass, 1e-11);
    closeArr(local.centroid, expected.centroid, 5e-4, 'fairing half COM');
    closeArr(local.inertia, expected.inertiaMatrix, 8e-4, 'fairing half inertia');
  }
});
