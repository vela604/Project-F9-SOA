/**
 * S20 Fleet — pure headless Vehicle Family / Member store (zero DOM).
 *
 * Mirrors the 2D reference's `js/fleet.js` architecture: a Vehicle Family owns a mandatory
 * Base member plus typed Members (`booster`, `interstage`, `stage`, `payloadSpace`). Default
 * families are seeded from the canonical 3D hardware SSOT and are locked; user-created
 * families/members are unlocked and persist to localStorage under `f9soa.fleetFamilies.v1`.
 *
 * This module does no rendering and reads no DOM globals.
 */

import {
  FAIRING_SPEC,
  GRID_FIN_SPEC,
  INTERSTAGE_SPEC,
  LANDING_LEG_SPEC,
  getHardwareSnapshot,
  resetHardwareOverrides,
} from '../../config/hardware-specs.js';

export const FLEET_FAMILIES_KEY = 'f9soa.fleetFamilies.v1';
export const MEMBER_ROLES = Object.freeze(['booster', 'interstage', 'stage', 'payloadSpace']);
export const ROLE_LABELS = Object.freeze({
  booster: 'Booster',
  interstage: 'Interstage',
  stage: 'Upper Stage',
  payloadSpace: 'Payload Space',
});

const clone = (value) => JSON.parse(JSON.stringify(value));
let idCounter = 0;

function uid(prefix) {
  idCounter += 1;
  return `${prefix}-${Date.now().toString(36)}-${idCounter.toString(36)}`;
}

function currentSpecs() {
  const liveActuators = getHardwareSnapshot().ACTUATOR_SPECS;
  return {
    gridFin: {
      spanM: GRID_FIN_SPEC.spanM,
      widthM: GRID_FIN_SPEC.widthM,
      depthM: GRID_FIN_SPEC.depthM,
      seamOffsetZ: GRID_FIN_SPEC.seamOffsetZ,
      stowedDragFactor: GRID_FIN_SPEC.stowedDragFactor,
      maxRate: liveActuators.gridFinDeploy.maxRate,
    },
    landingLeg: {
      minCowlingLengthM: LANDING_LEG_SPEC.minCowlingLengthM,
      pistonHullFraction: LANDING_LEG_SPEC.pistonHullFraction,
      pistonLegTipFraction: LANDING_LEG_SPEC.pistonLegTipFraction,
      maxRate: liveActuators.legDeploy.maxRate,
    },
    interstage: {
      visualMinLengthM: INTERSTAGE_SPEC.visualMinLengthM,
      sleeveRadiusFactor: INTERSTAGE_SPEC.sleeveRadiusFactor,
    },
    fairing: {
      visualOverlapDropM: FAIRING_SPEC.visualOverlapDropM,
      boatTailRadiusFactor: FAIRING_SPEC.boatTailRadiusFactor,
    },
  };
}

function roleDefaults(role) {
  const specs = currentSpecs();
  if (role === 'booster') {
    return {
      heightM: 42.6,
      diameterM: 3.66,
      bodyMaterial: 'al-li-2195',
      propellant: 'rp1-lox-chilled',
      propellantMassKg: 411000,
      engineLayout: 'octaweb-8-plus-1',
      thruster: 'merlin-1d',
      rcsArrangement: 'cold-gas-n2-interstage',
      recoveryMechanism: 'swing-out-legs-b5',
      aeroSurface: 'grid-fin-titanium-b5',
      payloadSpace: null,
      specs,
    };
  }
  if (role === 'interstage') {
    return {
      heightM: specs.interstage.visualMinLengthM,
      diameterM: 3.66,
      bodyMaterial: 'carbon-epoxy-im7-8552',
      propellant: null,
      propellantMassKg: 0,
      engineLayout: null,
      thruster: null,
      rcsArrangement: null,
      recoveryMechanism: null,
      aeroSurface: null,
      payloadSpace: null,
      specs,
    };
  }
  if (role === 'stage') {
    return {
      heightM: 12.6,
      diameterM: 3.66,
      bodyMaterial: 'al-li-2195',
      propellant: 'rp1-lox-chilled',
      propellantMassKg: 107500,
      engineLayout: 'single-vacuum-center',
      thruster: 'merlin-vacuum',
      rcsArrangement: 'upper-stage-rcs',
      recoveryMechanism: null,
      aeroSurface: null,
      payloadSpace: null,
      specs,
    };
  }
  return {
    heightM: 13.1,
    diameterM: 5.2,
    bodyMaterial: 'carbon-epoxy-im7-8552',
    propellant: null,
    propellantMassKg: 0,
    engineLayout: null,
    thruster: null,
    rcsArrangement: null,
    recoveryMechanism: null,
    aeroSurface: null,
    payloadSpace: 'clamshell-fairing-5m2',
    specs,
  };
}

function seedFamilies() {
  return [
    {
      id: 'falcon-9-b5',
      name: 'Falcon 9 Block 5',
      locked: true,
      baseId: 'f9b5-booster',
      memberIds: ['f9b5-booster', 'f9b5-interstage', 'f9b5-stage2', 'f9b5-fairing'],
    },
    {
      id: 'falcon-heavy',
      name: 'Falcon Heavy',
      locked: true,
      baseId: 'fh-core-booster',
      memberIds: ['fh-core-booster', 'fh-side-booster', 'fh-interstage', 'fh-stage2', 'fh-fairing'],
    },
  ];
}

function seedMembers() {
  const make = (id, familyId, role, name, overrides = {}) => {
    const defaults = roleDefaults(role);
    return {
      ...defaults,
      ...overrides,
      id,
      familyId,
      role,
      name,
      locked: true,
      specs: { ...defaults.specs, ...(overrides.specs ?? {}) },
    };
  };
  return [
    make('f9b5-booster', 'falcon-9-b5', 'booster', 'Falcon 9 Block 5 Booster'),
    make('f9b5-interstage', 'falcon-9-b5', 'interstage', 'Falcon 9 Interstage'),
    make('f9b5-stage2', 'falcon-9-b5', 'stage', 'Falcon 9 Upper Stage'),
    make('f9b5-fairing', 'falcon-9-b5', 'payloadSpace', 'Falcon 9 Fairing'),
    make('fh-core-booster', 'falcon-heavy', 'booster', 'Falcon Heavy Core Booster'),
    make('fh-side-booster', 'falcon-heavy', 'booster', 'Falcon Heavy Side Booster'),
    make('fh-interstage', 'falcon-heavy', 'interstage', 'Falcon Heavy Interstage'),
    make('fh-stage2', 'falcon-heavy', 'stage', 'Falcon Heavy Upper Stage'),
    make('fh-fairing', 'falcon-heavy', 'payloadSpace', 'Falcon Heavy Fairing'),
  ];
}

/**
 * Create a localStorage-backed Vehicle Family store.
 * @param {{storage?: object|null}} [options]
 */
export function createFamilyStore({ storage = null } = {}) {
  let families = [];
  let members = [];

  function persist() {
    if (!storage || typeof storage.setItem !== 'function') return;
    try {
      storage.setItem(FLEET_FAMILIES_KEY, JSON.stringify({ version: 1, families, members }));
    } catch { /* private mode / quota */ }
  }

  function reconcile(parsed) {
    const seededFamilies = seedFamilies();
    const seededMembers = seedMembers();
    const savedFamilies = Array.isArray(parsed?.families) ? parsed.families : [];
    const savedMembers = Array.isArray(parsed?.members) ? parsed.members : [];
    const savedFamilyById = new Map(savedFamilies.map((family) => [family.id, family]));
    const savedMemberById = new Map(savedMembers.map((member) => [member.id, member]));
    const nextFamilies = [];
    const nextMembers = [];

    for (const seedFamily of seededFamilies) {
      const savedFamily = savedFamilyById.get(seedFamily.id);
      const family = clone(seedFamily);
      if (savedFamily && Array.isArray(savedFamily.memberIds)) {
        for (const memberId of savedFamily.memberIds) {
          if (!family.memberIds.includes(memberId) && savedMemberById.has(memberId)) {
            family.memberIds.push(memberId);
          }
        }
        if (savedFamily.baseId && family.memberIds.includes(savedFamily.baseId)) {
          family.baseId = savedFamily.baseId;
        }
      }
      nextFamilies.push(family);

      for (const seedMember of seededMembers.filter((member) => member.familyId === seedFamily.id)) {
        const savedMember = savedMemberById.get(seedMember.id);
        if (savedMember) {
          nextMembers.push({
            ...clone(seedMember),
            ...clone(savedMember),
            id: seedMember.id,
            familyId: seedFamily.id,
            role: seedMember.role,
            locked: true,
            specs: { ...seedMember.specs, ...(savedMember.specs ?? {}) },
          });
        } else {
          nextMembers.push(clone(seedMember));
        }
      }
    }

    for (const savedFamily of savedFamilies) {
      if (seededFamilies.some((seed) => seed.id === savedFamily.id)) continue;
      nextFamilies.push({
        ...clone(savedFamily),
        locked: false,
        memberIds: Array.isArray(savedFamily.memberIds) ? [...savedFamily.memberIds] : [],
      });
    }

    for (const savedMember of savedMembers) {
      if (seededMembers.some((seed) => seed.id === savedMember.id)) continue;
      const family = nextFamilies.find((candidate) => candidate.id === savedMember.familyId);
      if (family && family.memberIds.includes(savedMember.id)) {
        nextMembers.push({ ...clone(savedMember), locked: Boolean(savedMember.locked) });
      }
    }

    families = nextFamilies;
    members = nextMembers;
  }

  /* load + reconcile on boot */
  let parsed = null;
  if (storage && typeof storage.getItem === 'function') {
    try {
      const raw = storage.getItem(FLEET_FAMILIES_KEY);
      if (raw) parsed = JSON.parse(raw);
    } catch { parsed = null; }
  }
  if (parsed && parsed.families && parsed.members) {
    reconcile(parsed);
    persist();
  } else {
    families = seedFamilies();
    members = seedMembers();
    persist();
  }

  const findFamily = (id) => families.find((family) => family.id === id) ?? null;
  const findMember = (id) => members.find((member) => member.id === id) ?? null;

  function listFamilies() {
    return families.map((family) => ({ ...family, memberIds: [...family.memberIds] }));
  }

  function getFamily(id) {
    const family = findFamily(id);
    return family ? { ...family, memberIds: [...family.memberIds] } : null;
  }

  function createFamily({ name } = {}) {
    const family = {
      id: uid('family'),
      name: String(name ?? '').trim() || 'Untitled Family',
      locked: false,
      baseId: null,
      memberIds: [],
    };
    families.push(family);
    persist();
    return { ...family, memberIds: [] };
  }

  function deleteFamily(id) {
    const family = findFamily(id);
    if (!family) return false;
    if (family.locked) throw new Error(`family "${id}" is locked`);
    families = families.filter((candidate) => candidate.id !== id);
    members = members.filter((member) => member.familyId !== id);
    persist();
    return true;
  }

  function listMembers(familyId) {
    const family = findFamily(familyId);
    if (!family) return [];
    return family.memberIds
      .map((memberId) => findMember(memberId))
      .filter(Boolean)
      .map((member) => clone(member));
  }

  function getMember(id) {
    const member = findMember(id);
    return member ? clone(member) : null;
  }

  function listAllMembers() {
    return members.map((member) => clone(member));
  }

  function createMember({ familyId, role, name, specs, ...fields } = {}) {
    const family = findFamily(familyId);
    if (!family) throw new Error(`unknown family "${familyId}"`);
    if (!MEMBER_ROLES.includes(role)) throw new Error(`unknown member role "${role}"`);
    const defaults = roleDefaults(role);
    const member = {
      ...defaults,
      ...fields,
      id: uid(role),
      familyId,
      role,
      name: String(name ?? '').trim() || ROLE_LABELS[role],
      locked: false,
      specs: { ...defaults.specs, ...(specs ?? {}) },
    };
    members.push(member);
    family.memberIds.push(member.id);
    if (role === 'booster' && !family.baseId) family.baseId = member.id;
    persist();
    return clone(member);
  }

  function updateMember(id, patch = {}) {
    const member = findMember(id);
    if (!member) throw new Error(`unknown member "${id}"`);
    const nextPatch = clone(patch);
    delete nextPatch.id;
    delete nextPatch.familyId;
    delete nextPatch.role;
    delete nextPatch.locked;
    const nextSpecs = nextPatch.specs ? { ...member.specs, ...nextPatch.specs } : member.specs;
    delete nextPatch.specs;
    Object.assign(member, nextPatch, { specs: nextSpecs });
    persist();
    return clone(member);
  }

  function duplicateMember(id, { familyId, name } = {}) {
    const source = findMember(id);
    if (!source) throw new Error(`unknown member "${id}"`);
    const target = findFamily(familyId ?? source.familyId);
    if (!target) throw new Error(`unknown family "${familyId ?? source.familyId}"`);
    const copy = {
      ...clone(source),
      id: uid(source.role),
      familyId: target.id,
      name: String(name ?? '').trim() || `${source.name} Copy`,
      locked: false,
    };
    members.push(copy);
    target.memberIds.push(copy.id);
    if (copy.role === 'booster' && !target.baseId) target.baseId = copy.id;
    persist();
    return clone(copy);
  }

  function deleteMember(id) {
    const member = findMember(id);
    if (!member) return false;
    if (member.locked) throw new Error(`member "${id}" is locked`);
    const family = findFamily(member.familyId);
    members = members.filter((candidate) => candidate.id !== id);
    if (family) {
      family.memberIds = family.memberIds.filter((memberId) => memberId !== id);
      if (family.baseId === id) {
        const nextBase = family.memberIds
          .map((memberId) => findMember(memberId))
          .find((candidate) => candidate?.role === 'booster');
        family.baseId = nextBase?.id ?? null;
      }
    }
    persist();
    return true;
  }

  function resetDefaults() {
    if (storage && typeof storage.removeItem === 'function') {
      try { storage.removeItem(FLEET_FAMILIES_KEY); } catch { /* ignore */ }
    }
    resetHardwareOverrides(storage);
    families = seedFamilies();
    members = seedMembers();
    persist();
    return listFamilies();
  }

  return Object.freeze({
    listFamilies,
    getFamily,
    createFamily,
    deleteFamily,
    listMembers,
    getMember,
    listAllMembers,
    createMember,
    updateMember,
    duplicateMember,
    deleteMember,
    resetDefaults,
  });
}
