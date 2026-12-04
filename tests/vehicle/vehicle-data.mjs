// Shared loader for the S10 tests and report (not a *.test.mjs file, so the runner skips it).
import { readFileSync } from 'node:fs';
import { buildVehicle } from '../../src/vehicle/stack-builder.js';

const read = (relative) => JSON.parse(readFileSync(new URL(relative, import.meta.url), 'utf8'));

export const loadVehicleData = () => ({
  vehicles: read('../../data/vehicles/f9-vehicles.json'),
  structures: read('../../data/parts/f9b5-structures.json').parts,
});

export const buildOne = (data, id) => buildVehicle(data.vehicles, id, { structureDefinitions: data.structures });

export const buildAllVehicles = (data) => data.vehicles.vehicles.map((v) => buildOne(data, v.id));
