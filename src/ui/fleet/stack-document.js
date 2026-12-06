// Stack builder document (S20b, Plan §4.3, §7, §9.1).
//
// A user-built vehicle is a tree of mass blocks: an aft-to-forward stack plus radial booster
// subtrees. Each block is rendered and simulated as a `body` part (mass, radius, length), with an
// optional data-defined engine layout. That keeps custom stacks inside the existing data-driven
// vehicle pipeline: `toVehicleData()` is the same shape the shipped vehicles use, so the stack flies
// through buildVehicle, the mass properties, the feed and the command deck with no special case.
//
// Honest limits: a block's mass is entered by the user (it is not derived from wall thickness or a
// material), and the summary height is the sum of the top-level block lengths because body parts do
// not define the structure envelope the shipped tanks do. The page says so next to the preview.
//
// Ids are stable and unique across the whole document: engines are attached per item id, so a
// duplicate would collide inside the assembly.

import { getEngineLayout } from '../../parts/engine-layouts.js';
import { buildVehicle } from '../../vehicle/stack-builder.js';

export const STACK_SCHEMA = 1;

/** Menu of data-defined layouts a block may mount (validated again through getEngineLayout). */
export const ENGINE_LAYOUT_CHOICES = Object.freeze([
  Object.freeze({ value: '', label: 'no engines' }),
  Object.freeze({ value: 'falcon9-octaweb', label: 'Falcon 9 octaweb (9 x Merlin 1D)' }),
  Object.freeze({ value: 'falcon9-second-stage', label: 'Falcon 9 second stage (1 x MVac)' }),
  Object.freeze({ value: 'starship-ship-6', label: 'Starship ship (6 x Raptor 3)' }),
  Object.freeze({ value: 'super-heavy-33', label: 'Super Heavy (33 x Raptor 3)' }),
]);

const ID_PATTERN = /^[A-Za-z][A-Za-z0-9_.-]*$/;

export class StackDocumentError extends Error {
  constructor(code, path, message) {
    super(`${path}: ${message}`);
    this.name = 'StackDocumentError';
    this.code = code;
    this.path = path;
  }
}

const fail = (code, path, message) => {
  throw new StackDocumentError(code, path, message);
};

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const positive = (value) => typeof value === 'number' && Number.isFinite(value) && value > 0;

function checkId(id, path) {
  if (typeof id !== 'string' || !ID_PATTERN.test(id)) fail('bad_id', path, `must match ${ID_PATTERN}, got ${String(id)}`);
  return id;
}

/** A block with defaults that build a small but valid vehicle. */
export function createStackItem({
  id,
  name = id,
  stage = 's1',
  massKg = 10000,
  radiusM = 1.8,
  lengthM = 5,
  engines = null,
} = {}) {
  checkId(id, 'item.id');
  if (typeof name !== 'string' || name.length === 0) fail('bad_name', `${id}.name`, 'must be a non-empty string');
  if (typeof stage !== 'string' || stage.length === 0) fail('bad_stage', `${id}.stage`, 'must be a non-empty string');
  if (!positive(massKg)) fail('bad_mass', `${id}.massKg`, 'must be a finite mass > 0');
  if (!positive(radiusM)) fail('bad_radius', `${id}.radiusM`, 'must be a finite radius > 0');
  if (!positive(lengthM)) fail('bad_length', `${id}.lengthM`, 'must be a finite length > 0');
  let engineSpec = null;
  if (engines && engines.layout) {
    if (!getEngineLayout(engines.layout)) fail('unknown_layout', `${id}.engines.layout`, `no engine layout "${engines.layout}"`);
    const datumZ = engines.datumZ ?? 0;
    if (typeof datumZ !== 'number' || !Number.isFinite(datumZ)) fail('bad_datum', `${id}.engines.datumZ`, 'must be finite');
    engineSpec = { layout: engines.layout, datumZ, acceptLegacy: engines.acceptLegacy !== false };
  }
  return { id, name, stage, massKg, radiusM, lengthM, engines: engineSpec, radials: [] };
}

function cloneItem(item) {
  return {
    ...item,
    engines: item.engines ? { ...item.engines } : null,
    radials: item.radials.map((radial) => ({
      ...radial,
      stack: radial.stack.map((child) => cloneItem(child)),
    })),
  };
}

function itemToData(item, index) {
  const attachments = item.radials.map((radial, radialIndex) => ({
    point: {
      name: `radial-${radialIndex + 1}`,
      zFraction: 0.5,
      radius: item.radiusM + radial.radiusM,
      azimuthDeg: radial.azimuthDeg,
      faceOutward: true,
    },
    stack: radial.stack.map((child) => blockToData(child)),
  }));
  return {
    ...blockToData(item),
    ...(attachments.length > 0 ? { attachments } : {}),
  };
}

function blockToData(item) {
  const spec = {
    id: item.id,
    name: item.name,
    stage: item.stage,
    part: {
      body: {
        kind: 'structure',
        shape: 'cylinder',
        massKg: item.massKg,
        radiusM: item.radiusM,
        lengthM: item.lengthM,
      },
    },
  };
  if (item.engines) {
    spec.engines = {
      layout: item.engines.layout,
      datumZ: item.engines.datumZ,
      acceptLegacy: item.engines.acceptLegacy,
      acceptLegacyBasis: 'custom stack: legacy engine transients/gimbal limits accepted in the fleet editor',
    };
  }
  return spec;
}

function allIds(items, out = []) {
  for (const item of items) {
    out.push(item.id);
    for (const radial of item.radials) {
      out.push(radial.id);
      allIds(radial.stack, out);
    }
  }
  return out;
}

function validateTree(items) {
  if (!Array.isArray(items) || items.length === 0) return ['stack: at least one block is required'];
  const errors = [];
  const ids = new Set();
  for (const id of allIds(items)) {
    if (!ID_PATTERN.test(id)) errors.push(`id "${id}": must match ${ID_PATTERN}`);
    if (ids.has(id)) errors.push(`id "${id}": duplicate id in the stack`);
    ids.add(id);
  }
  const walk = (list, path) => {
    for (const item of list) {
      if (!positive(item.massKg)) errors.push(`${path}.${item.id}.massKg: must be > 0`);
      if (!positive(item.radiusM)) errors.push(`${path}.${item.id}.radiusM: must be > 0`);
      if (!positive(item.lengthM)) errors.push(`${path}.${item.id}.lengthM: must be > 0`);
      if (typeof item.stage !== 'string' || item.stage.length === 0) errors.push(`${path}.${item.id}.stage: required`);
      if (item.engines && !getEngineLayout(item.engines.layout)) errors.push(`${path}.${item.id}.engines.layout: unknown`);
      for (const radial of item.radials) {
        if (!(radial.azimuthDeg >= 0 && radial.azimuthDeg < 360)) errors.push(`${path}.${item.id}.${radial.id}.azimuthDeg: must be in [0, 360)`);
        if (!positive(radial.radiusM)) errors.push(`${path}.${item.id}.${radial.id}.radiusM: must be > 0`);
        if (radial.stack.length === 0) errors.push(`${path}.${item.id}.${radial.id}: booster stack is empty`);
        walk(radial.stack, `${path}.${item.id}.${radial.id}`);
      }
    }
  };
  walk(items, 'stack');
  return errors;
}

/**
 * @param {object} [options]
 * @param {string} [options.id='custom-stack']
 * @param {string} [options.name='Custom stack']
 * @param {object[]} [options.items]
 */
export function createStackDocument({ id = 'custom-stack', name = 'Custom stack', items = null } = {}) {
  checkId(id, 'stack.id');
  if (typeof name !== 'string' || name.length === 0) fail('bad_name', 'stack.name', 'must be a non-empty string');
  let blocks = items ? items.map((item) => cloneItem(item)) : [createStackItem({ id: 'block-1', name: 'First block', massKg: 25000, lengthM: 20 })];

  const findTop = (itemId) => blocks.find((item) => item.id === itemId) ?? null;

  function addItem(partial = {}, { afterId = null } = {}) {
    const item = createStackItem(partial);
    if (allIds(blocks).includes(item.id)) fail('duplicate_id', 'item.id', `"${item.id}" is already used`);
    if (afterId === null) blocks.push(item);
    else {
      const index = blocks.findIndex((entry) => entry.id === afterId);
      if (index === -1) fail('unknown_item', 'afterId', `no block "${String(afterId)}"`);
      blocks.splice(index + 1, 0, item);
    }
    return item;
  }

  const document = {
    get id() { return id; },
    get name() { return name; },
    setName(next) {
      if (typeof next !== 'string' || next.length === 0) fail('bad_name', 'stack.name', 'must be a non-empty string');
      name = next;
      return document;
    },
    /** Deep copy of the block tree, safe for rendering. */
    items: () => blocks.map((item) => cloneItem(item)),
    addItem,
    removeItem(itemId) {
      if (blocks.length <= 1) fail('last_item', 'items', 'a stack needs at least one block');
      const index = blocks.findIndex((entry) => entry.id === itemId);
      if (index === -1) fail('unknown_item', 'itemId', `no block "${String(itemId)}"`);
      blocks.splice(index, 1);
      return document;
    },
    move(itemId, delta) {
      const index = blocks.findIndex((entry) => entry.id === itemId);
      if (index === -1) fail('unknown_item', 'itemId', `no block "${String(itemId)}"`);
      const target = Math.min(blocks.length - 1, Math.max(0, index + delta));
      const [item] = blocks.splice(index, 1);
      blocks.splice(target, 0, item);
      return document;
    },
    updateItem(itemId, patch = {}) {
      const item = findTop(itemId);
      if (!item) fail('unknown_item', 'itemId', `no block "${String(itemId)}"`);
      const allowed = ['name', 'stage', 'massKg', 'radiusM', 'lengthM'];
      for (const [key, value] of Object.entries(patch)) {
        if (!allowed.includes(key)) fail('bad_field', `item.${key}`, `unknown field; allowed: ${allowed.join(', ')}`);
        if (key === 'name' || key === 'stage') {
          if (typeof value !== 'string' || value.length === 0) fail('bad_value', `item.${key}`, 'must be a non-empty string');
        } else if (!positive(value)) fail('bad_value', `item.${key}`, 'must be a finite number > 0');
        item[key] = value;
      }
      return item;
    },
    setEngines(itemId, engines) {
      const item = findTop(itemId);
      if (!item) fail('unknown_item', 'itemId', `no block "${String(itemId)}"`);
      item.engines = engines && engines.layout ? createStackItem({ ...item, id: item.id, engines }).engines : null;
      return item;
    },
    addRadial(parentId, partial = {}) {
      const parent = findTop(parentId);
      if (!parent) fail('unknown_item', 'parentId', `no block "${String(parentId)}"`);
      const radialId = partial.id ?? `${parent.id}-booster-${parent.radials.length + 1}`;
      checkId(radialId, 'radial.id');
      if (allIds(blocks).includes(radialId)) fail('duplicate_id', 'radial.id', `"${radialId}" is already used`);
      const particle = createStackItem({
        id: `${radialId}-body`,
        name: partial.name ?? `${parent.name} side booster`,
        stage: partial.stage ?? 's1',
        massKg: partial.massKg ?? 20000,
        radiusM: partial.radiusM ?? parent.radiusM * 0.7,
        lengthM: partial.lengthM ?? parent.lengthM * 0.8,
      });
      const radial = {
        id: radialId,
        name: partial.name ?? `${parent.name} side booster`,
        azimuthDeg: partial.azimuthDeg ?? (parent.radials.length === 0 ? 0 : 180),
        radiusM: partial.radiusM ?? parent.radiusM * 0.7,
        stack: [particle],
      };
      parent.radials.push(radial);
      return radial;
    },
    updateRadial(parentId, radialId, patch = {}) {
      const parent = findTop(parentId);
      if (!parent) fail('unknown_item', 'parentId', `no block "${String(parentId)}"`);
      const radial = parent.radials.find((entry) => entry.id === radialId);
      if (!radial) fail('unknown_radial', 'radialId', `no radial "${String(radialId)}"`);
      if (patch.azimuthDeg !== undefined) {
        if (!(typeof patch.azimuthDeg === 'number' && patch.azimuthDeg >= 0 && patch.azimuthDeg < 360)) {
          fail('bad_value', 'radial.azimuthDeg', 'must be in [0, 360)');
        }
        radial.azimuthDeg = patch.azimuthDeg;
      }
      if (patch.radiusM !== undefined) {
        if (!positive(patch.radiusM)) fail('bad_value', 'radial.radiusM', 'must be > 0');
        radial.radiusM = patch.radiusM;
        radial.stack[0].radiusM = patch.radiusM;
      }
      if (patch.massKg !== undefined) {
        if (!positive(patch.massKg)) fail('bad_value', 'radial.massKg', 'must be > 0');
        radial.stack[0].massKg = patch.massKg;
      }
      if (patch.lengthM !== undefined) {
        if (!positive(patch.lengthM)) fail('bad_value', 'radial.lengthM', 'must be > 0');
        radial.stack[0].lengthM = patch.lengthM;
      }
      if (patch.stage !== undefined) radial.stack[0].stage = patch.stage;
      return radial;
    },
    removeRadial(parentId, radialId) {
      const parent = findTop(parentId);
      if (!parent) fail('unknown_item', 'parentId', `no block "${String(parentId)}"`);
      const index = parent.radials.findIndex((entry) => entry.id === radialId);
      if (index === -1) fail('unknown_radial', 'radialId', `no radial "${String(radialId)}"`);
      parent.radials.splice(index, 1);
      return document;
    },

    validate: () => validateTree(blocks),

    /** The vehicle definition this document describes (data-driven, same shape as shipped data). */
    toVehicle() {
      return {
        id,
        name,
        _comment: 'Fleet stack builder: mass blocks with data-defined engine layouts. User-entered block masses.',
        stack: blocks.map((item, index) => itemToData(item, index)),
        burns: [],
        targets: [],
      };
    },

    /** Extra vehicle data for the fleet store / sim page (merged with the shipped vehicles). */
    toVehicleData(base = null) {
      return {
        vehicles: [document.toVehicle()],
        engineEnvelopes: { ...(base?.engineEnvelopes ?? {}) },
        structureDefinitions: [...(base?.structureDefinitions ?? [])],
      };
    },

    /** Build preview through the real stack builder. */
    preview(base = null) {
      const errors = document.validate();
      if (errors.length > 0) return Object.freeze({ ok: false, errors: Object.freeze(errors) });
      try {
        const vehicles = [...(base?.vehicles ?? []), document.toVehicle()];
        const built = buildVehicle(
          { ...(base ?? {}), vehicles },
          id,
          { structureDefinitions: base?.structureDefinitions ?? [] },
        );
        const massKg = built.assembly.massProperties().mass;
        const heightM = blocks.reduce((sum, item) => sum + item.lengthM, 0);
        return Object.freeze({
          ok: true,
          massKg,
          heightM,
          blockMassKg: blocks.reduce((sum, item) => sum + item.massKg, 0),
          parts: built.assembly.size,
          blockCount: blocks.length,
          radialCount: blocks.reduce((sum, item) => sum + item.radials.length, 0),
        });
      } catch (error) {
        return Object.freeze({ ok: false, errors: Object.freeze([error.message]) });
      }
    },

    toJSON() {
      return Object.freeze({ schema: STACK_SCHEMA, id, name, items: blocks.map((item) => cloneItem(item)) });
    },
    exportJSON(space = 2) {
      return JSON.stringify(document.toJSON(), null, space);
    },
    load(data) {
      if (!isObject(data) || data.schema !== STACK_SCHEMA || !Array.isArray(data.items)) {
        fail('bad_document', 'stack', `must be { schema: ${STACK_SCHEMA}, items: [...] }`);
      }
      const next = data.items.map((item) => {
        const base = createStackItem({
          id: item.id,
          name: item.name ?? item.id,
          stage: item.stage ?? 's1',
          massKg: item.massKg,
          radiusM: item.radiusM,
          lengthM: item.lengthM,
          engines: item.engines,
        });
        base.radials = (item.radials ?? []).map((radial) => ({
          id: radial.id,
          name: radial.name ?? radial.id,
          azimuthDeg: radial.azimuthDeg ?? 0,
          radiusM: radial.radiusM ?? base.radiusM / 2,
          stack: (radial.stack ?? []).map((child) => createStackItem(child)),
        }));
        return base;
      });
      const errors = validateTree(next);
      if (errors.length > 0) fail('invalid_stack', 'stack', errors.join('; '));
      blocks = next;
      if (typeof data.id === 'string') id = checkId(data.id, 'stack.id');
      if (typeof data.name === 'string' && data.name.length > 0) name = data.name;
      return document;
    },
  };
  return Object.freeze(document);
}
