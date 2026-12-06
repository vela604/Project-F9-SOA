// Per-body cards (S19, Plan §9.2): one card per rigid body, auto-opened when a separation creates it.
//
// The cards are a view model. `sync` compares the body map with the bodies already seen and reports
// `newlyOpened`, so the page can open the bodies panel (phase-aware panels, S18) without polling
// events. Focus, follow and camera requests leave through callbacks; the page owns the render world.

import { CAMERA_RIG_IDS } from '../render/camera-rigs.js';

export class BodyCardsError extends Error {
  constructor(code, path, message) {
    super(`${path}: ${message}`);
    this.name = 'BodyCardsError';
    this.code = code;
    this.path = path;
  }
}

const fail = (code, path, message) => {
  throw new BodyCardsError(code, path, message);
};

function stagesOf(body) {
  const stages = [];
  for (const part of body.assembly?.nodes?.values?.() ?? []) {
    const stage = part.capabilities?.stage;
    if (typeof stage === 'string' && !stages.includes(stage)) stages.push(stage);
  }
  return Object.freeze(stages);
}

/**
 * @param {object} [options]
 * @param {(bodyId:string)=>void} [options.onFocus]
 * @param {(bodyId:string, rigId:string)=>void} [options.onCamera]
 */
export function createBodyCards({ onFocus = null, onCamera = null } = {}) {
  if (onFocus !== null && typeof onFocus !== 'function') throw new TypeError('createBodyCards: onFocus must be a function');
  if (onCamera !== null && typeof onCamera !== 'function') throw new TypeError('createBodyCards: onCamera must be a function');

  const cards = new Map();
  let firstSync = true;
  let focusBodyId = null;
  let followedBodyId = null;

  const card = (id) => {
    const value = cards.get(id);
    if (!value) fail('unknown_body', 'bodyId', `no card for body "${String(id)}"`);
    return value;
  };

  const bodyCards = {
    get focusBodyId() { return focusBodyId; },
    get followedBodyId() { return followedBodyId; },

    /**
     * Refresh the cards from the simulation body map.
     * @param {Map<string, object>} bodies
     * @param {object} [context] optional per-body flight numbers (e.g. from the planet samples)
     * @returns {{newlyOpened:string[], cards:Array}}
     */
    sync(bodies, { flight = null } = {}) {
      if (!bodies || typeof bodies.values !== 'function') throw new TypeError('bodyCards.sync: bodies must be a Map');
      const newlyOpened = [];
      const live = new Set();
      for (const body of bodies.values()) {
        live.add(body.id);
        let entry = cards.get(body.id);
        if (!entry) {
          entry = { id: body.id, open: true, closedByUser: false };
          cards.set(body.id, entry);
          if (!firstSync) newlyOpened.push(body.id);
        }
        const numbers = flight?.get?.(body.id) ?? null;
        entry.massKg = body.mass;
        entry.parts = body.assembly?.size ?? null;
        entry.legsDeploy = body.legsDeploy ?? null;
        entry.stages = stagesOf(body);
        entry.altitudeM = numbers?.altitudeM ?? null;
        entry.speedMps = numbers?.speedMps ?? null;
        entry.focused = body.id === focusBodyId;
        entry.followed = body.id === followedBodyId;
      }
      for (const id of [...cards.keys()]) {
        if (!live.has(id)) {
          cards.delete(id);
          if (focusBodyId === id) focusBodyId = null;
          if (followedBodyId === id) followedBodyId = null;
        }
      }
      if (focusBodyId === null && live.size > 0) focusBodyId = [...live][0];
      firstSync = false;
      return Object.freeze({ newlyOpened: Object.freeze(newlyOpened), cards: this.list() });
    },

    list() {
      return Object.freeze([...cards.values()].map((entry) => Object.freeze({
        id: entry.id,
        open: entry.open && !entry.closedByUser,
        massKg: entry.massKg,
        parts: entry.parts,
        stages: entry.stages,
        legsDeploy: entry.legsDeploy,
        altitudeM: entry.altitudeM,
        speedMps: entry.speedMps,
        focused: entry.id === focusBodyId,
        followed: entry.id === followedBodyId,
      })));
    },

    isOpen(id) {
      const entry = card(id);
      return entry.open && !entry.closedByUser;
    },

    open(id) {
      const entry = card(id);
      entry.open = true;
      entry.closedByUser = false;
      return entry;
    },

    close(id) {
      const entry = card(id);
      entry.closedByUser = true;
      return entry;
    },

    focus(id) {
      card(id);
      focusBodyId = id;
      onFocus?.(id);
      return id;
    },

    /** Focus a body and put the camera on it (chase rig by default). */
    follow(id, rigId = 'chase') {
      card(id);
      bodyCards.camera(id, rigId);
      followedBodyId = id;
      focusBodyId = id;
      onFocus?.(id);
      return id;
    },

    camera(id, rigId) {
      card(id);
      if (!CAMERA_RIG_IDS.includes(rigId)) {
        fail('unknown_rig', 'rigId', `must be one of ${CAMERA_RIG_IDS.join(', ')}, got ${String(rigId)}`);
      }
      onCamera?.(id, rigId);
      return rigId;
    },
  };
  return Object.freeze(bodyCards);
}
