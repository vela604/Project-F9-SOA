/**
 * S20 Fleet — Stack Builder core (pure JS, zero DOM).
 *
 * Data-driven vehicle stack tree editor, 100% compatible with `src/vehicle/stack-builder.js`
 * and `src/vehicle/vehicle-report.js`. All mutations are pure and immutable: they return a new
 * cloned vehicle definition and never mutate the shipped defaults.
 */

import {
  expandItems,
  buildVehicle,
} from '../../vehicle/stack-builder.js';
import { summariseVehicle } from '../../vehicle/vehicle-report.js';
import { FleetError } from './part-editor.js';

/** The fleet error type is shared with the parts editor so every UI layer reports the same shape. */
export { FleetError };

const fail = (code, message) => {
  throw new FleetError(code, message);
};

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/** Deep-clone `{ structures, vehicles }` fleet data so edits never mutate shipped defaults. */
export function cloneVehicleData(baseData) {
  if (!isObject(baseData)) fail('bad_data', 'cloneVehicleData: baseData must be { structures, vehicles }');
  return JSON.parse(JSON.stringify(baseData));
}

/** Map a built structure part's capabilities to a UI-friendly part kind string. */
function partKindOf(built) {
  if (!built) return 'unknown';
  const { kind, capabilities } = built;
  if (kind === 'engine') return 'engine';
  if (capabilities?.propellantTank) return 'tank';
  if (capabilities?.gridFin) return 'grid-fin';
  if (kind === 'body') return 'body';
  return 'structure';
}

/**
 * Expand `vehicleDef.stack` into a UI-friendly tree of nodes, including recursive nested
 * `attachments` (legs, grid fins, fairing halves, radial side boosters).
 *
 * @returns {Array<{id,name,stage,partKind,hasEngines,engineLayout,attachmentCount,attachments}>}
 */
export function listStackTree(vehicleDef, templates = {}) {
  if (!isObject(vehicleDef) || !Array.isArray(vehicleDef.stack)) {
    fail('bad_vehicle', 'listStackTree: vehicleDef must have a stack array');
  }
  const expanded = expandItems(vehicleDef.stack, templates);
  return expanded.map((item) => buildStackNode(item, templates));
}

function buildStackNode(item, templates) {
  const part = item.part ?? {};
  const node = Object.freeze({
    id: item.id,
    name: item.name ?? '',
    stage: item.stage ?? null,
    partKind: part.structure ? 'structure' : part.tank ? 'tank' : part.body ? 'body' : 'unknown',
    hasEngines: !!item.engines,
    engineLayout: item.engines ? item.engines.layout : null,
    attachmentCount: Array.isArray(item.attachments) ? item.attachments.length : 0,
    attachments: Object.freeze(
      (item.attachments ?? []).flatMap((att) =>
        expandItems(att.stack ?? [], templates).map((stackItem) => buildStackNode(stackItem, templates))
      )
    ),
  });
  return node;
}

/**
 * Pure immutable stack mutation. Returns a new cloned vehicleDef.
 *
 * Supported actions:
 *  - { type: 'add-item', item, index? }
 *  - { type: 'remove-item', itemId }
 *  - { type: 'move-item', itemId, direction: 'up' | 'down' }
 *  - { type: 'add-attachment', parentId, attachment }
 *  - { type: 'update-item', itemId, patch }
 */
export function mutateStack(vehicleDef, action) {
  if (!isObject(vehicleDef) || !Array.isArray(vehicleDef.stack)) {
    fail('bad_vehicle', 'mutateStack: vehicleDef must have a stack array');
  }
  if (!isObject(action) || typeof action.type !== 'string') {
    fail('bad_action', 'mutateStack: action must be { type, ... }');
  }
  const next = JSON.parse(JSON.stringify(vehicleDef)); // deep clone

  // Recursively find an item by id within a stack (including nested attachment stacks).
  const findItem = (items, id) => {
    for (const item of items) {
      if (item.id === id) return item;
      if (Array.isArray(item.attachments)) {
        for (const att of item.attachments) {
          if (Array.isArray(att.stack)) {
            const found = findItem(att.stack, id);
            if (found) return found;
          }
        }
      }
    }
    return null;
  };

  // Recursively remove an item by id from a stack (including nested attachment stacks).
  const removeItem = (items, id) => {
    for (let i = 0; i < items.length; i += 1) {
      const item = items[i];
      if (item.id === id) {
        items.splice(i, 1);
        return true;
      }
      if (Array.isArray(item.attachments)) {
        for (const att of item.attachments) {
          if (Array.isArray(att.stack) && removeItem(att.stack, id)) {
            return true;
          }
        }
      }
    }
    return false;
  };

  switch (action.type) {
    case 'add-item': {
      if (!isObject(action.item)) fail('bad_action', "add-item: action.item must be an object");
      const index = action.index === undefined || action.index < 0 ? next.stack.length : Math.min(action.index, next.stack.length);
      next.stack.splice(index, 0, action.item);
      return Object.freeze(next);
    }
    case 'remove-item': {
      if (typeof action.itemId !== 'string') fail('bad_action', "remove-item: action.itemId must be a string");
      if (!removeItem(next.stack, action.itemId)) {
        fail('unknown_stack', `mutateStack: no item with id "${String(action.itemId)}"`);
      }
      return Object.freeze(next);
    }
    case 'move-item': {
      if (typeof action.itemId !== 'string') fail('bad_action', "move-item: action.itemId must be a string");
      if (!['up', 'down'].includes(action.direction)) fail('bad_action', "move-item: direction must be 'up' or 'down'");
      const index = next.stack.findIndex((item) => item.id === action.itemId);
      if (index < 0) fail('unknown_stack', `mutateStack: no top-level item with id "${String(action.itemId)}"`);
      const target = action.direction === 'up' ? index - 1 : index + 1;
      if (target < 0 || target >= next.stack.length) return Object.freeze(next); // already at edge
      const [moved] = next.stack.splice(index, 1);
      next.stack.splice(target, 0, moved);
      return Object.freeze(next);
    }
    case 'add-attachment': {
      if (typeof action.parentId !== 'string') fail('bad_action', "add-attachment: action.parentId must be a string");
      if (!isObject(action.attachment) || !Array.isArray(action.attachment.stack)) {
        fail('bad_action', "add-attachment: action.attachment must be { stack: [...] }");
      }
      const parent = findItem(next.stack, action.parentId);
      if (!parent) fail('unknown_stack', `mutateStack: no item with id "${String(action.parentId)}"`);
      parent.attachments = [...(parent.attachments ?? []), action.attachment];
      return Object.freeze(next);
    }
    case 'update-item': {
      if (typeof action.itemId !== 'string') fail('bad_action', "update-item: action.itemId must be a string");
      if (!isObject(action.patch)) fail('bad_action', "update-item: action.patch must be an object");
      const target = findItem(next.stack, action.itemId);
      if (!target) fail('unknown_stack', `mutateStack: no item with id "${String(action.itemId)}"`);
      Object.assign(target, action.patch);
      return Object.freeze(next);
    }
    default:
      fail('bad_action', `mutateStack: unknown action type "${String(action.type)}"`);
  }
}

/**
 * Deep-clone `vehicleDef` and inject/update the payload item with the given spec.
 * The payload item is matched by `id` ending in `'payload'` or `part.body?.kind === 'payload'`.
 * If none exists, a payload body item is appended at the top of the stack.
 *
 * @returns {object} a new cloned vehicleDef (never mutates the input)
 */
export function injectPayloadIntoVehicle(vehicleDef, payloadSpec) {
  if (!isObject(vehicleDef) || !Array.isArray(vehicleDef.stack)) {
    fail('bad_vehicle', 'injectPayloadIntoVehicle: vehicleDef must have a stack array');
  }
  if (!isObject(payloadSpec)) fail('bad_payload', 'injectPayloadIntoVehicle: payloadSpec must be an object');
  const next = JSON.parse(JSON.stringify(vehicleDef));
  const patch = {
    massKg: Number.isFinite(payloadSpec.massKg) ? payloadSpec.massKg : 0,
    radiusM: Number.isFinite(payloadSpec.radiusM) ? payloadSpec.radiusM : 0,
    lengthM: Number.isFinite(payloadSpec.lengthM) ? payloadSpec.lengthM : 0,
  };
  let injected = false;
  const injectInto = (items) => {
    for (const item of items) {
      if ((typeof item.id === 'string' && item.id.endsWith('payload')) || item.part?.body?.kind === 'payload') {
        if (!item.part) item.part = {};
        if (!item.part.body) item.part.body = {};
        item.part.body.massKg = patch.massKg;
        item.part.body.radiusM = patch.radiusM;
        item.part.body.lengthM = patch.lengthM;
        item.part.body.kind = 'payload';
        injected = true;
        return true;
      }
      if (Array.isArray(item.attachments) && injectInto(item.attachments)) return true;
    }
    return false;
  };
  if (!injectInto(next.stack)) {
    // Append a payload body at the top of the stack.
    next.stack.push({
      id: `${vehicleDef.id}-payload`,
      name: payloadSpec.name ?? 'Payload',
      stage: next.stack.length > 0 ? next.stack[next.stack.length - 1].stage ?? 's2' : 's2',
      part: { body: { kind: 'payload', shape: 'cylinder', ...patch } },
    });
  }
  return Object.freeze(next);
}

/**
 * Build a vehicle from `{ structures, vehicles }` data and produce a live evaluation report.
 *
 * @returns {{ ok, built, summary, errors }}
 *   On success: `{ ok: true, built, summary: { id,name,partCount,heightM,massKg,centerOfMass,burns,totalDvVacMps,twrSl }, errors: [] }`
 *   On failure: `{ ok: false, built: null, summary: null, errors: [message] }`
 */
export function evaluateVehicleStack(vehicleData, vehicleId) {
  if (!isObject(vehicleData)) fail('bad_data', 'evaluateVehicleStack: vehicleData must be an object');
  if (typeof vehicleId !== 'string' || vehicleId.length === 0) fail('bad_vehicle', 'evaluateVehicleStack: vehicleId must be a non-empty string');
  try {
    const buildData = {
      vehicles: vehicleData.vehicles.vehicles,
      templates: vehicleData.vehicles.templates ?? {},
      engineEnvelopes: vehicleData.vehicles.engineEnvelopes ?? {},
    };
    const built = buildVehicle(buildData, vehicleId, {
      structureDefinitions: vehicleData.structureDefinitions ?? [],
    });
    const summary = summariseVehicle(built);
    const liftoffBurn = summary.burns.find((b) => b.thrustSlN !== undefined);
    return Object.freeze({
      ok: true,
      built,
      summary: Object.freeze({
        id: summary.id,
        name: summary.name,
        partCount: summary.partCount,
        heightM: summary.heightM,
        massKg: summary.massKg,
        centerOfMass: summary.centerOfMass,
        burns: summary.burns,
        totalDvVacMps: summary.totalDvVacMps,
        twrSl: liftoffBurn ? liftoffBurn.twrSl : null,
      }),
      errors: [],
    });
  } catch (error) {
    return Object.freeze({
      ok: false,
      built: null,
      summary: null,
      errors: [String(error?.message ?? error)],
    });
  }
}
