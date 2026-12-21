/**
 * S20 Fleet DOM Shell — 4-slide Fleet workspace.
 *
 * Mounts the Parts Editor, Stack Builder, Payloads, and Missions slides into `root`.
 * Every created DOM node is appended to its parent (no orphaned elements).
 * Pure rendering layer: all data flows through `store`; `onLaunch` receives the handoff result.
 */

import { el } from '../panels/dom.js';
import { buildSchemaFields, validatePartParams, previewPartMass } from './part-editor.js';
import { listStackTree, mutateStack, injectPayloadIntoVehicle, evaluateVehicleStack } from './stack-editor.js';
import { createFamilyStore, MEMBER_ROLES, ROLE_LABELS } from './families.js';
import { getComponentsByCategory, commitComponentFieldUpdates, resetHardwareOverrides } from '../components/registry.js';
import { listMaterials } from '../../parts/materials.js';
import { listPropellants } from '../../parts/propellants.js';
import {
  ACTUATOR_SPECS,
  FAIRING_SPEC,
  GRID_FIN_SPEC,
  INTERSTAGE_SPEC,
  LANDING_LEG_SPEC,
} from '../../config/hardware-specs.js';

const SLIDES = Object.freeze(['families', 'stack', 'payloads', 'missions', 'parts']);
const SLIDE_LABELS = Object.freeze({
  families: 'Vehicles',
  stack: 'Stacks',
  payloads: 'Payloads',
  missions: 'Missions',
  parts: 'Parts (Raw)',
});

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/** Create an element and append it to `container` in one call (prevents orphaned nodes). */
function appendEl(container, tag, attrs = {}, children = []) {
  const node = el(container, tag, attrs, children);
  container.append(node);
  return node;
}

function humanize(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value.toLocaleString(undefined, { maximumFractionDigits: 3 }) : String(value);
  return String(value ?? '');
}

/**
 * Read current form values. `<select>` inputs (enum/ref parameters) keep their string ids; only
 * numeric inputs are coerced so a catalog id such as `al-li-2195` never becomes `NaN`.
 */
function readFormValues(inputs) {
  const values = {};
  for (const [key, input] of inputs) {
    if (input.type === 'checkbox') values[key] = input.checked;
    else if (input.tagName === 'SELECT') values[key] = input.value === '' ? undefined : input.value;
    else values[key] = input.value === '' ? undefined : Number(input.value);
  }
  return values;
}

/**
 * Clone a part definition's schema and refresh each spec's `default` with the validated SI value.
 * Schema specs are never replaced by bare numbers: `{ ...spec, default }` keeps type/unit/min/max.
 */
function withUpdatedDefaults(definition, values) {
  const raw = definition.params;
  const params = {};
  if (raw && Array.isArray(raw.keys) && raw.params) {
    for (const key of raw.keys) {
      const spec = raw.params[key];
      params[key] = { ...spec, default: Object.hasOwn(values, key) ? values[key] : spec.default };
    }
    return { ...definition, params: { params, keys: [...raw.keys] } };
  }
  for (const [key, spec] of Object.entries(raw ?? {})) {
    params[key] = { ...spec, default: Object.hasOwn(values, key) ? values[key] : spec.default };
  }
  return { ...definition, params };
}

/**
 * Mount the Fleet page into `root`.
 * @param {object} options
 * @param {Element} options.root  container element
 * @param {object} options.store  createFleetStore() result
 * @param {object|null} options.sites  sites registry
 * @param {object|null} options.storage  localStorage-compatible store for SSOT overrides
 * @param {string} options.initialSlide  first slide to render (defaults to `parts`)
 * @param {function|null} options.onLaunch  called with { key, url, handoff } on "Fly This"
 */
export function mountFleetPage({ root, store, sites = null, storage = null, initialSlide = 'parts', onLaunch = null }) {
  const doc = root.ownerDocument ?? globalThis.document;
  root.replaceChildren();
  root.classList.add('fleet-root');

  /** Prompt for a value without assuming a browser global exists (headless safe). */
  function ask(message, fallback = null) {
    const promptFn = doc?.defaultView?.prompt ?? globalThis.prompt;
    if (typeof promptFn !== 'function') return fallback;
    const answer = promptFn.call(doc?.defaultView ?? globalThis, message, fallback ?? undefined);
    if (answer === null || answer === undefined || answer === '') return fallback;
    return String(answer);
  }

  const familyStore = createFamilyStore({ storage });

  let currentSlide = SLIDES.includes(initialSlide) ? initialSlide : 'parts';

  /* ── top nav ───────────────────────────────────────────────────── */

  const nav = appendEl(root, 'nav', { class: 'fleet-nav' });
  const brand = appendEl(nav, 'div', { class: 'fleet-brand' });
  appendEl(brand, 'b', { text: 'ZADS · Vehicle Control' });

  const slideTabs = appendEl(nav, 'div', { class: 'fleet-tabs' });
  const tabButtons = {};
  for (const slide of SLIDES) {
    const btn = appendEl(slideTabs, 'button', {
      class: `fleet-tab${slide === currentSlide ? ' active' : ''}`,
      type: 'button',
      text: SLIDE_LABELS[slide],
    });
    tabButtons[slide] = btn;
    btn.addEventListener('click', () => {
      currentSlide = slide;
      for (const [s, b] of Object.entries(tabButtons)) {
        b.classList.toggle('active', s === slide);
      }
      renderSlide(slide);
    });
  }

  const navActions = appendEl(nav, 'div', { class: 'fleet-nav-actions' });
  const homeLink = appendEl(navActions, 'a', {
    class: 'ui-button ui-small', href: 'index.html', text: 'Home',
  });
  const componentsLink = appendEl(navActions, 'a', {
    class: 'ui-button ui-small', href: 'components.html', text: 'Components',
  });
  const exportBtn = appendEl(navActions, 'button', {
    class: 'ui-button ui-small', type: 'button', text: 'Export JSON',
  });
  const importBtn = appendEl(navActions, 'button', {
    class: 'ui-button ui-small', type: 'button', text: 'Import JSON',
  });
  const controlRoomLink = appendEl(navActions, 'a', {
    class: 'ui-button ui-small', href: 'sim-full.html', text: 'Control Room →',
  });
  const minimalLink = appendEl(navActions, 'a', {
    class: 'ui-button ui-small', href: 'sim-minimal.html', text: 'Minimal →',
  });

  exportBtn.addEventListener('click', () => {
    try {
      const json = store.exportFleetJson();
      download(doc, 'f9-fleet.json', json, 'application/json');
    } catch (error) {
      flash(`export failed: ${error.message}`, 'danger');
    }
  });

  importBtn.addEventListener('click', () => {
    const json = ask('Paste fleet JSON');
    if (!json) return;
    try {
      store.importFleetJson(json);
      flash('fleet imported', 'accent');
      renderSlide(currentSlide);
    } catch (error) {
      flash(`import failed: ${error.message}`, 'danger');
    }
  });

  /* ── flash ─────────────────────────────────────────────────────── */

  const flashEl = appendEl(root, 'div', { class: 'fleet-flash' });
  function flash(message, tone = 'accent') {
    flashEl.textContent = message;
    flashEl.className = `fleet-flash fleet-flash-${tone}`;
    flashEl.style.opacity = '1';
    setTimeout(() => { flashEl.style.opacity = '0'; }, 2000);
  }

  function download(document, filename, text, mime) {
    const view = document.defaultView;
    const BlobCtor = view?.Blob ?? globalThis.Blob;
    const URLCtor = view?.URL ?? globalThis.URL;
    if (!BlobCtor || !URLCtor?.createObjectURL) return false;
    const url = URLCtor.createObjectURL(new BlobCtor([text], { type: mime }));
    const anchor = appendEl(document.body, 'a', { href: url, download: filename, style: 'display:none' });
    anchor.click();
    anchor.remove?.();
    URLCtor.revokeObjectURL(url);
    return true;
  }

  /* ── slide container ───────────────────────────────────────────── */

  const slideContainer = appendEl(root, 'div', { class: 'fleet-slide-container' });

  function renderSlide(slide) {
    slideContainer.replaceChildren();
    if (slide === 'families') renderFamiliesSlide();
    else if (slide === 'stack') renderStackSlide();
    else if (slide === 'payloads') renderPayloadsSlide();
    else if (slide === 'missions') renderMissionsSlide();
    else if (slide === 'parts') renderPartsSlide();
  }

  /* ── Slide 1: Vehicles — Families, Base & typed Members ─────────── */

  let selectedFamilyId = null;
  let selectedMemberId = null;
  let memberMode = 'detail';
  let showRolePicker = false;

  /** Snapshot the live SSOT in the same shape stored on every family member. */
  function liveSpecsSnapshot() {
    return {
      gridFin: {
        spanM: GRID_FIN_SPEC.spanM,
        widthM: GRID_FIN_SPEC.widthM,
        depthM: GRID_FIN_SPEC.depthM,
        seamOffsetZ: GRID_FIN_SPEC.seamOffsetZ,
        stowedDragFactor: GRID_FIN_SPEC.stowedDragFactor,
        maxRate: ACTUATOR_SPECS.gridFinDeploy.maxRate,
      },
      landingLeg: {
        minCowlingLengthM: LANDING_LEG_SPEC.minCowlingLengthM,
        pistonHullFraction: LANDING_LEG_SPEC.pistonHullFraction,
        pistonLegTipFraction: LANDING_LEG_SPEC.pistonLegTipFraction,
        maxRate: ACTUATOR_SPECS.legDeploy.maxRate,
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

  function catalogLabel(categoryId, id) {
    if (!id) return '—';
    const type = getComponentsByCategory(categoryId).find((candidate) => candidate.id === id);
    return type?.displayName ?? id;
  }

  function materialLabel(id) {
    if (!id) return '—';
    return listMaterials().find((material) => material.id === id)?.name ?? id;
  }

  function propellantLabel(id) {
    if (!id) return '—';
    return listPropellants().find((propellant) => propellant.id === id)?.name ?? id;
  }

  function selectFamily(familyId) {
    selectedFamilyId = familyId;
    selectedMemberId = null;
    memberMode = 'detail';
    showRolePicker = false;
    renderSlide('families');
  }

  function selectMember(memberId) {
    selectedMemberId = memberId;
    memberMode = 'detail';
    showRolePicker = false;
    renderSlide('families');
  }

  function roleBadge(parent, role) {
    return appendEl(parent, 'span', { class: `fleet-role-badge role-${role}`, text: ROLE_LABELS[role] ?? role });
  }

  function memberCard(parent, member) {
    const card = appendEl(parent, 'div', {
      class: `fleet-member-card${selectedMemberId === member.id ? ' selected' : ''}`,
    });
    const top = appendEl(card, 'div', { class: 'fleet-member-card-head' });
    appendEl(top, 'b', { text: member.name });
    roleBadge(top, member.role);
    if (member.locked) appendEl(top, 'span', { class: 'fleet-lock-badge', text: 'DEFAULT' });
    appendEl(card, 'div', {
      class: 'fleet-muted',
      text: `${humanize(member.heightM)} m × ${humanize(member.diameterM)} m`,
    });
    card.addEventListener('click', () => selectMember(member.id));
    return card;
  }

  function specGroup(parent, title, rows) {
    const group = appendEl(parent, 'div', { class: 'fleet-spec-group' });
    appendEl(group, 'b', { text: title });
    for (const [label, value] of rows) {
      const row = appendEl(group, 'div', { class: 'fleet-spec-row' });
      appendEl(row, 'span', { class: 'fleet-spec-label', text: label });
      appendEl(row, 'span', { class: 'fleet-spec-value', text: String(value ?? '—') });
    }
    return group;
  }

  function renderFamiliesSlide() {
    const box = appendEl(slideContainer, 'div', { class: 'fleet-panel fleet-families' });

    const head = appendEl(box, 'div', { class: 'fleet-panel-head' });
    appendEl(head, 'b', { text: 'Vehicles' });
    appendEl(head, 'span', { class: 'fleet-muted', text: 'families → base + members → role forms → live hardware SSOT' });

    const body = appendEl(box, 'div', { class: 'fleet-panel-body' });

    const left = appendEl(body, 'div', { class: 'fleet-col fleet-col-families-list' });
    const right = appendEl(body, 'div', { class: 'fleet-col fleet-col-family-detail' });

    const families = familyStore.listFamilies();
    if (selectedFamilyId === null || !families.some((family) => family.id === selectedFamilyId)) {
      selectedFamilyId = families[0]?.id ?? null;
      selectedMemberId = null;
      memberMode = 'detail';
    }
    const selectedFamily = selectedFamilyId ? familyStore.getFamily(selectedFamilyId) : null;
    if (selectedMemberId !== null && !familyStore.getMember(selectedMemberId)) selectedMemberId = null;
    const selectedMember = selectedMemberId ? familyStore.getMember(selectedMemberId) : null;

    /* Left column: family tree */
    const actions = appendEl(left, 'div', { class: 'fleet-family-actions' });
    const newFamilyBtn = appendEl(actions, 'button', {
      class: 'ui-button ui-small ui-primary', type: 'button', text: '+ New Family',
    });
    const resetBtn = appendEl(actions, 'button', {
      class: 'ui-button ui-small', type: 'button', text: 'Reset SSOT',
    });

    newFamilyBtn.addEventListener('click', () => {
      const name = ask('New family name', 'New Family');
      if (!name) return;
      const family = familyStore.createFamily({ name });
      flash('family created — add a base booster', 'accent');
      selectFamily(family.id);
    });

    resetBtn.addEventListener('click', () => {
      familyStore.resetDefaults();
      selectedMemberId = null;
      memberMode = 'detail';
      flash('families and hardware SSOT restored to defaults', 'accent');
      renderSlide('families');
    });

    appendEl(left, 'b', { text: 'Families' });
    const tree = appendEl(left, 'div', { class: 'fleet-family-tree' });
    if (families.length === 0) {
      appendEl(tree, 'div', { class: 'fleet-muted', text: 'no vehicle families yet' });
    }
    for (const family of families) {
      const familyRow = appendEl(tree, 'div', {
        class: `fleet-family-row${family.id === selectedFamilyId ? ' selected' : ''}`,
      });
      const familyHead = appendEl(familyRow, 'div', { class: 'fleet-family-head' });
      appendEl(familyHead, 'b', { text: family.name });
      if (family.locked) appendEl(familyHead, 'span', { class: 'fleet-lock-badge', text: 'DEFAULT' });
      familyHead.addEventListener('click', () => selectFamily(family.id));

      const memberWrap = appendEl(familyRow, 'div', { class: 'fleet-family-members' });
      for (const member of familyStore.listMembers(family.id)) {
        const row = appendEl(memberWrap, 'div', {
          class: `fleet-family-member${member.id === selectedMemberId ? ' selected' : ''}`,
        });
        appendEl(row, 'span', { class: 'fleet-family-member-name', text: member.name });
        roleBadge(row, member.role);
        if (member.id === family.baseId) appendEl(row, 'span', { class: 'fleet-base-badge', text: 'BASE' });
        row.addEventListener('click', (event) => {
          event?.stopPropagation?.();
          selectMember(member.id);
        });
      }
    }

    /* Right column: family detail, member detail, or member edit form */
    if (selectedMember && (memberMode === 'edit' || memberMode === 'new')) {
      renderMemberForm(right, selectedFamily, selectedMember);
    } else if (selectedMember) {
      renderMemberDetail(right, selectedFamily, selectedMember);
    } else if (selectedFamily) {
      renderFamilyDetail(right, selectedFamily);
    } else {
      appendEl(right, 'div', { class: 'fleet-muted', text: 'select a vehicle family to inspect its base and members' });
    }
  }

  function renderFamilyDetail(parent, family) {
    const head = appendEl(parent, 'div', { class: 'fleet-family-detail-head' });
    appendEl(head, 'b', { text: family.name });
    if (family.locked) appendEl(head, 'span', { class: 'fleet-lock-badge', text: 'DEFAULT' });

    const actions = appendEl(parent, 'div', { class: 'fleet-family-detail-actions' });
    const addBtn = appendEl(actions, 'button', {
      class: 'ui-button ui-small ui-primary', type: 'button', text: '+ Add Member',
    });
    addBtn.addEventListener('click', () => {
      showRolePicker = !showRolePicker;
      renderSlide('families');
    });

    if (!family.locked) {
      const delBtn = appendEl(actions, 'button', {
        class: 'ui-button ui-small ui-danger', type: 'button', text: 'Delete Family',
      });
      delBtn.addEventListener('click', () => {
        try {
          familyStore.deleteFamily(family.id);
          selectedFamilyId = null;
          flash('family deleted', 'danger');
          renderSlide('families');
        } catch (error) {
          flash(`delete failed: ${error.message}`, 'danger');
        }
      });
    }

    appendEl(parent, 'a', {
      class: 'ui-button ui-small', href: 'components.html', text: 'Components Library →',
    });

    if (showRolePicker) {
      appendEl(parent, 'b', { text: 'Add Member — choose a role' });
      const picker = appendEl(parent, 'div', { class: 'fleet-role-picker' });
      for (const role of MEMBER_ROLES) {
        const card = appendEl(picker, 'button', {
          class: `fleet-role-picker-card role-${role}`,
          type: 'button',
        });
        appendEl(card, 'b', { text: ROLE_LABELS[role] });
        appendEl(card, 'span', {
          class: 'fleet-muted',
          text: role === 'booster'
            ? 'propulsion, recovery, aero surfaces'
            : role === 'interstage'
              ? 'sleeve geometry + separation'
              : role === 'stage'
                ? 'vacuum propulsion + RCS'
                : 'fairing / payload envelope',
        });
        card.addEventListener('click', () => {
          const member = familyStore.createMember({ familyId: family.id, role });
          selectedMemberId = member.id;
          memberMode = 'edit';
          showRolePicker = false;
          flash(`${ROLE_LABELS[role]} member created`, 'accent');
          renderSlide('families');
        });
      }
    }

    const base = family.baseId ? familyStore.getMember(family.baseId) : null;
    appendEl(parent, 'b', { text: 'Base' });
    const baseWrap = appendEl(parent, 'div', { class: 'fleet-base-wrap' });
    if (base) memberCard(baseWrap, base);
    else appendEl(baseWrap, 'div', { class: 'fleet-muted', text: 'no base booster yet — add a Booster member' });

    appendEl(parent, 'b', { text: 'Members' });
    const membersWrap = appendEl(parent, 'div', { class: 'fleet-member-grid' });
    const others = familyStore.listMembers(family.id).filter((member) => member.id !== family.baseId);
    if (others.length === 0) appendEl(membersWrap, 'div', { class: 'fleet-muted', text: 'no additional members' });
    for (const member of others) memberCard(membersWrap, member);
  }

  function renderMemberDetail(parent, family, member) {
    const head = appendEl(parent, 'div', { class: 'fleet-family-detail-head' });
    appendEl(head, 'b', { text: member.name });
    roleBadge(head, member.role);
    appendEl(head, 'span', {
      class: 'fleet-lock-badge',
      text: member.locked ? 'DEFAULT' : 'CUSTOM',
    });

    const actions = appendEl(parent, 'div', { class: 'fleet-family-detail-actions' });
    const backBtn = appendEl(actions, 'button', {
      class: 'ui-button ui-small', type: 'button', text: '← Family',
    });
    const editBtn = appendEl(actions, 'button', {
      class: 'ui-button ui-small ui-primary', type: 'button', text: 'Edit',
    });
    const dupBtn = appendEl(actions, 'button', {
      class: 'ui-button ui-small', type: 'button', text: 'Duplicate',
    });

    backBtn.addEventListener('click', () => selectFamily(family?.id ?? member.familyId));
    editBtn.addEventListener('click', () => {
      memberMode = 'edit';
      renderSlide('families');
    });
    dupBtn.addEventListener('click', () => {
      const copy = familyStore.duplicateMember(member.id, { name: `${member.name} Copy` });
      flash('member duplicated as an unlocked custom member', 'accent');
      selectMember(copy.id);
    });

    const live = liveSpecsSnapshot();
    specGroup(parent, 'Geometry & Mass', [
      ['Height', `${humanize(member.heightM)} m`],
      ['Diameter', `${humanize(member.diameterM)} m`],
    ]);

    specGroup(parent, 'Hardware Types (Components Library)', [
      ['Engine layout', catalogLabel('engineLayout', member.engineLayout)],
      ['Thruster', catalogLabel('thruster', member.thruster)],
      ['RCS arrangement', catalogLabel('rcsArrangement', member.rcsArrangement)],
      ['Recovery mechanism', catalogLabel('recoveryMechanism', member.recoveryMechanism)],
      ['Aero surface', catalogLabel('aeroSurface', member.aeroSurface)],
      ['Payload space', catalogLabel('payloadSpace', member.payloadSpace)],
    ]);

    specGroup(parent, 'Materials & Propellant', [
      ['Body material', materialLabel(member.bodyMaterial)],
      ['Propellant', propellantLabel(member.propellant)],
      ['Propellant mass', member.propellantMassKg ? `${humanize(member.propellantMassKg)} kg` : '—'],
    ]);

    if (member.role === 'booster') {
      specGroup(parent, 'Live SSOT Parameters — Landing Legs', [
        ['Cowling length', `${live.landingLeg.minCowlingLengthM} m`],
        ['Piston hull anchor', live.landingLeg.pistonHullFraction],
        ['Piston leg attach', live.landingLeg.pistonLegTipFraction],
        ['Deploy rate', `${live.landingLeg.maxRate} 1/s`],
      ]);
      specGroup(parent, 'Live SSOT Parameters — Grid Fins', [
        ['Span', `${live.gridFin.spanM} m`],
        ['Width', `${live.gridFin.widthM} m`],
        ['Cell depth', `${live.gridFin.depthM} m`],
        ['Seam offset', `${live.gridFin.seamOffsetZ} m`],
        ['Stowed drag factor', live.gridFin.stowedDragFactor],
        ['Deploy rate', `${live.gridFin.maxRate} 1/s`],
      ]);
    } else if (member.role === 'interstage') {
      specGroup(parent, 'Live SSOT Parameters — Interstage', [
        ['Interstage length', `${live.interstage.visualMinLengthM} m`],
        ['Sleeve radius factor', live.interstage.sleeveRadiusFactor],
      ]);
    } else if (member.role === 'payloadSpace') {
      specGroup(parent, 'Live SSOT Parameters — Fairing', [
        ['Fairing S2 overlap', `${live.fairing.visualOverlapDropM} m`],
        ['Boat-tail ratio', live.fairing.boatTailRatioFactor ?? live.fairing.boatTailRadiusFactor],
      ]);
    }
  }

  function formSection(parent, title) {
    const section = appendEl(parent, 'div', { class: 'fleet-form-section' });
    appendEl(section, 'b', { text: title });
    return section;
  }

  function formRow(parent, label, control, hint = null) {
    const row = appendEl(parent, 'div', { class: 'fleet-form-row' });
    appendEl(row, 'label', { text: label });
    row.append(control);
    if (hint) appendEl(row, 'span', { class: 'fleet-muted', text: hint });
    return control;
  }

  function catalogSelect(parent, label, categoryId, value) {
    const select = appendEl(parent, 'select');
    for (const type of getComponentsByCategory(categoryId)) {
      appendEl(select, 'option', { value: type.id, text: type.displayName ?? type.id });
    }
    if (value && !getComponentsByCategory(categoryId).some((type) => type.id === value)) {
      appendEl(select, 'option', { value, text: value });
    }
    if (value) select.value = value;
    return formRow(parent, label, select);
  }

  function ssotRow(parent, label, entry, value) {
    const input = appendEl(parent, 'input', {
      type: 'number',
      step: 'any',
      value: String(value),
    });
    formRow(parent, label, input, entry.unit ? entry.unit : null);
    return { ...entry, input };
  }

  function renderMemberForm(parent, family, member) {
    const head = appendEl(parent, 'div', { class: 'fleet-family-detail-head' });
    appendEl(head, 'b', {
      text: memberMode === 'new' ? 'New Member' : `Edit — ${member.name}`,
    });
    roleBadge(head, member.role);

    const actions = appendEl(parent, 'div', { class: 'fleet-family-detail-actions' });
    const cancelBtn = appendEl(actions, 'button', {
      class: 'ui-button ui-small', type: 'button', text: 'Cancel',
    });
    const saveBtn = appendEl(actions, 'button', {
      class: 'ui-button ui-small ui-primary', type: 'button', text: 'Save Member',
    });
    cancelBtn.addEventListener('click', () => {
      memberMode = 'detail';
      renderSlide('families');
    });

    const form = appendEl(parent, 'div', { class: 'fleet-form fleet-member-form' });

    const universal = formSection(form, 'Geometry & Mass');
    const nameIn = appendEl(universal, 'input', { type: 'text', value: member.name });
    formRow(universal, 'Name', nameIn);
    const heightIn = appendEl(universal, 'input', { type: 'number', step: 'any', value: String(member.heightM ?? 0) });
    formRow(universal, 'Height (m)', heightIn);
    const diameterIn = appendEl(universal, 'input', { type: 'number', step: 'any', value: String(member.diameterM ?? 0) });
    formRow(universal, 'Diameter (m)', diameterIn);

    const materialSelect = appendEl(universal, 'select');
    for (const material of listMaterials()) {
      appendEl(materialSelect, 'option', { value: material.id, text: material.name ?? material.id });
    }
    if (member.bodyMaterial) materialSelect.value = member.bodyMaterial;
    formRow(universal, 'Body Material', materialSelect);

    let propellantIn = null;
    let propellantMassIn = null;
    let engineLayoutIn = null;
    let thrusterIn = null;
    let rcsIn = null;
    let recoveryIn = null;
    let aeroIn = null;
    let payloadSpaceIn = null;

    if (member.role === 'booster' || member.role === 'stage') {
      const section = formSection(form, 'Propulsion');
      const propellantSelect = appendEl(section, 'select');
      for (const propellant of listPropellants()) {
        appendEl(propellantSelect, 'option', { value: propellant.id, text: propellant.name ?? propellant.id });
      }
      if (member.propellant) propellantSelect.value = member.propellant;
      propellantIn = formRow(section, 'Propellant', propellantSelect);
      propellantMassIn = appendEl(section, 'input', {
        type: 'number', step: 'any', value: String(member.propellantMassKg ?? 0),
      });
      formRow(section, 'Propellant Mass (kg)', propellantMassIn);
      engineLayoutIn = catalogSelect(section, 'Engine Layout', 'engineLayout', member.engineLayout);
      thrusterIn = catalogSelect(section, 'Thruster', 'thruster', member.thruster);
      rcsIn = catalogSelect(section, 'RCS Arrangement', 'rcsArrangement', member.rcsArrangement);
    }

    const live = liveSpecsSnapshot();
    const ssotInputs = [];

    if (member.role === 'booster') {
      const hardware = formSection(form, 'Recovery & Aero Hardware');
      recoveryIn = catalogSelect(hardware, 'Recovery Mechanism', 'recoveryMechanism', member.recoveryMechanism);
      ssotInputs.push(ssotRow(hardware, 'Cowling length', { group: 'LANDING_LEG_SPEC', key: 'minCowlingLengthM', unit: 'm' }, live.landingLeg.minCowlingLengthM));
      ssotInputs.push(ssotRow(hardware, 'Piston hull anchor', { group: 'LANDING_LEG_SPEC', key: 'pistonHullFraction', unit: 'ratio' }, live.landingLeg.pistonHullFraction));
      ssotInputs.push(ssotRow(hardware, 'Piston leg attach', { group: 'LANDING_LEG_SPEC', key: 'pistonLegTipFraction', unit: 'ratio' }, live.landingLeg.pistonLegTipFraction));
      ssotInputs.push(ssotRow(hardware, 'Leg deploy rate', { group: 'ACTUATOR_SPECS', subKey: 'legDeploy', key: 'maxRate', unit: '1/s' }, live.landingLeg.maxRate));

      aeroIn = catalogSelect(hardware, 'Aero Surface', 'aeroSurface', member.aeroSurface);
      ssotInputs.push(ssotRow(hardware, 'Fin span', { group: 'GRID_FIN_SPEC', key: 'spanM', unit: 'm' }, live.gridFin.spanM));
      ssotInputs.push(ssotRow(hardware, 'Fin width', { group: 'GRID_FIN_SPEC', key: 'widthM', unit: 'm' }, live.gridFin.widthM));
      ssotInputs.push(ssotRow(hardware, 'Cell depth', { group: 'GRID_FIN_SPEC', key: 'depthM', unit: 'm' }, live.gridFin.depthM));
      ssotInputs.push(ssotRow(hardware, 'Seam offset', { group: 'GRID_FIN_SPEC', key: 'seamOffsetZ', unit: 'm' }, live.gridFin.seamOffsetZ));
      ssotInputs.push(ssotRow(hardware, 'Stowed drag factor', { group: 'GRID_FIN_SPEC', key: 'stowedDragFactor', unit: 'ratio' }, live.gridFin.stowedDragFactor));
      ssotInputs.push(ssotRow(hardware, 'Grid-fin deploy rate', { group: 'ACTUATOR_SPECS', subKey: 'gridFinDeploy', key: 'maxRate', unit: '1/s' }, live.gridFin.maxRate));
    } else if (member.role === 'interstage') {
      const section = formSection(form, 'Interstage SSOT');
      ssotInputs.push(ssotRow(section, 'Interstage length', { group: 'INTERSTAGE_SPEC', key: 'visualMinLengthM', unit: 'm' }, live.interstage.visualMinLengthM));
      ssotInputs.push(ssotRow(section, 'Sleeve radius factor', { group: 'INTERSTAGE_SPEC', key: 'sleeveRadiusFactor', unit: 'ratio' }, live.interstage.sleeveRadiusFactor));
    } else if (member.role === 'payloadSpace') {
      const section = formSection(form, 'Payload Space SSOT');
      payloadSpaceIn = catalogSelect(section, 'Payload Space Type', 'payloadSpace', member.payloadSpace);
      ssotInputs.push(ssotRow(section, 'Fairing S2 overlap', { group: 'FAIRING_SPEC', key: 'visualOverlapDropM', unit: 'm' }, live.fairing.visualOverlapDropM));
      ssotInputs.push(ssotRow(section, 'Boat-tail ratio', { group: 'FAIRING_SPEC', key: 'boatTailRadiusFactor', unit: 'ratio' }, live.fairing.boatTailRadiusFactor));
    }

    saveBtn.addEventListener('click', () => {
      const patch = {
        name: String(nameIn.value ?? '').trim() || member.name,
        heightM: Number(heightIn.value),
        diameterM: Number(diameterIn.value),
        bodyMaterial: materialSelect.value || member.bodyMaterial,
      };
      if (member.role === 'booster' || member.role === 'stage') {
        patch.propellant = propellantIn.value || null;
        patch.propellantMassKg = Number(propellantMassIn.value);
        patch.engineLayout = engineLayoutIn.value || null;
        patch.thruster = thrusterIn.value || null;
        patch.rcsArrangement = rcsIn.value || null;
      }
      if (member.role === 'booster') {
        patch.recoveryMechanism = recoveryIn.value || null;
        patch.aeroSurface = aeroIn.value || null;
      }
      if (member.role === 'payloadSpace') {
        patch.payloadSpace = payloadSpaceIn.value || null;
      }

      const ssotUpdates = [];
      for (const entry of ssotInputs) {
        const value = Number(entry.input.value);
        if (!Number.isFinite(value)) continue;
        ssotUpdates.push({ group: entry.group, subKey: entry.subKey, key: entry.key, value });
      }
      if (ssotUpdates.length > 0) commitComponentFieldUpdates(ssotUpdates, storage);
      patch.specs = liveSpecsSnapshot();

      try {
        familyStore.updateMember(member.id, patch);
        memberMode = 'detail';
        flash('member saved — live SSOT applied to physics + 3D', 'accent');
        renderSlide('families');
      } catch (error) {
        flash(`save failed: ${error.message}`, 'danger');
      }
    });
  }

  /* ── Slide 1: Parts Editor ─────────────────────────────────────── */

  let selectedPartId = null;

  function renderPartsSlide() {
    const box = appendEl(slideContainer, 'div', { class: 'fleet-panel fleet-parts' });

    const head = appendEl(box, 'div', { class: 'fleet-panel-head' });
    appendEl(head, 'b', { text: 'Parts Editor' });
    appendEl(head, 'span', { class: 'fleet-muted', text: 'schema-driven forms · live mass preview' });

    const body = appendEl(box, 'div', { class: 'fleet-panel-body' });

    const left = appendEl(body, 'div', { class: 'fleet-col fleet-col-parts-list' });
    const right = appendEl(body, 'div', { class: 'fleet-col fleet-col-part-form' });

    /* part list */
    appendEl(left, 'b', { text: 'Custom Parts' });
    const listWrap = appendEl(left, 'div', { class: 'fleet-part-list' });
    const parts = store.listParts();
    if (parts.size === 0) {
      appendEl(listWrap, 'div', { class: 'fleet-muted', text: 'no custom parts yet' });
    } else {
      for (const [id, def] of parts) {
        const row = appendEl(listWrap, 'div', { class: `fleet-part-row${selectedPartId === id ? ' selected' : ''}` });
        appendEl(row, 'b', { text: def.name ?? id });
        appendEl(row, 'span', { class: 'fleet-muted', text: `· ${def.kind ?? 'structure'}` });
        row.addEventListener('click', () => {
          selectedPartId = id;
          renderSlide('parts');
        });
      }
    }

    const newBtn = appendEl(left, 'button', {
      class: 'ui-button ui-small ui-primary', type: 'button', text: 'New Part',
    });
    const structureSelect = appendEl(left, 'select', { class: 'fleet-structure-select' });
    const structureIds = [...store.listStructures().keys()];
    for (const sid of structureIds) {
      appendEl(structureSelect, 'option', { value: sid, text: sid });
    }
    newBtn.addEventListener('click', () => {
      const sourceId = structureSelect.value || structureIds[0];
      if (!sourceId) {
        flash('no structure definitions available', 'danger');
        return;
      }
      const source = store.listStructures().get(sourceId);
      const newId = ask('New part id');
      if (!newId) return;
      const newName = ask('New part name', newId);
      try {
        store.savePart({ ...source, id: newId, name: newName ?? newId });
        selectedPartId = newId;
        flash('part created', 'accent');
        renderSlide('parts');
      } catch (error) {
        flash(`create failed: ${error.message}`, 'danger');
      }
    });

    /* form */
    if (selectedPartId) {
      const def = store.getPart(selectedPartId);
      appendEl(right, 'b', { text: def.name ?? selectedPartId });
      appendEl(right, 'span', { class: 'fleet-muted', text: `id: ${def.id} · kind: ${def.kind ?? 'structure'}` });

      const fields = buildSchemaFields(def.params ?? {});
      const form = appendEl(right, 'div', { class: 'fleet-form' });
      const inputs = new Map();

      for (const field of fields) {
        const row = appendEl(form, 'div', { class: 'fleet-form-row' });
        appendEl(row, 'label', { text: field.label });
        if (field.description) appendEl(row, 'span', { class: 'fleet-muted', text: field.description });

        let input;
        if (field.type === 'boolean') {
          input = appendEl(row, 'input', { type: 'checkbox' });
          input.checked = Boolean(field.defaultValue);
        } else if (field.type === 'enum' || field.type === 'ref') {
          input = appendEl(row, 'select');
          for (const option of field.options ?? []) {
            appendEl(input, 'option', { value: option, text: option });
          }
          input.value = field.defaultValue ?? '';
        } else {
          input = appendEl(row, 'input', {
            type: 'number',
            step: 'any',
            min: field.displayMin !== null ? field.displayMin : undefined,
            max: field.displayMax !== null ? field.displayMax : undefined,
            placeholder: field.defaultValue !== null ? String(field.defaultValue) : '',
          });
          if (field.defaultValue !== null) input.value = String(field.defaultValue);
        }
        inputs.set(field.key, input);
        appendEl(row, 'span', { class: 'fleet-muted', text: `${field.displayUnit ?? field.unit ?? '-'}` });
      }

      const saveBtn = appendEl(right, 'button', {
        class: 'ui-button ui-small ui-primary', type: 'button', text: 'Save Part',
      });
      const resetBtn = appendEl(right, 'button', {
        class: 'ui-button ui-small', type: 'button', text: 'Reset',
      });
      const delBtn = appendEl(right, 'button', {
        class: 'ui-button ui-small ui-danger', type: 'button', text: 'Delete',
      });

      const errOut = appendEl(right, 'div', { class: 'fleet-error' });

      saveBtn.addEventListener('click', () => {
        const rawValues = readFormValues(inputs);
        try {
          const result = validatePartParams(def, rawValues, { useDisplayUnits: true });
          if (!result.ok) {
            errOut.textContent = result.errors.map((e) => e.message).join(' · ');
            return;
          }
          store.savePart(withUpdatedDefaults(def, result.values));
          errOut.textContent = '';
          flash('part saved', 'accent');
          renderSlide('parts');
        } catch (error) {
          errOut.textContent = String(error?.message ?? error);
        }
      });

      resetBtn.addEventListener('click', () => {
        renderSlide('parts');
      });

      delBtn.addEventListener('click', () => {
        store.resetPart(selectedPartId);
        selectedPartId = null;
        flash('part deleted', 'danger');
        renderSlide('parts');
      });

      /* preview */
      const preview = appendEl(right, 'div', { class: 'fleet-preview' });
      appendEl(preview, 'b', { text: 'Mass Preview' });
      try {
        const rawValues = readFormValues(inputs);
        const pv = previewPartMass(def, rawValues);
        if (pv.ok) {
          appendEl(preview, 'div', { text: `mass: ${humanize(pv.massKg)} kg` });
          appendEl(preview, 'div', { text: `COM z: ${humanize(pv.centerOfMass[2])} m` });
        } else {
          appendEl(preview, 'div', { class: 'fleet-muted', text: 'preview unavailable' });
        }
      } catch {
        appendEl(preview, 'div', { class: 'fleet-muted', text: 'preview unavailable' });
      }
    } else {
      appendEl(right, 'div', { class: 'fleet-muted', text: 'select a part to edit, or click New Part' });
    }
  }

  /* ── Slide 2: Stack Builder ────────────────────────────────────── */

  let selectedVehicleId = null;
  let selectedItemId = null;

  function renderStackSlide() {
    const box = appendEl(slideContainer, 'div', { class: 'fleet-panel fleet-stack' });

    const head = appendEl(box, 'div', { class: 'fleet-panel-head' });
    appendEl(head, 'b', { text: 'Stack Builder' });
    appendEl(head, 'span', { class: 'fleet-muted', text: 'tree editor · live mass / TWR / Δv' });

    const body = appendEl(box, 'div', { class: 'fleet-panel-body' });

    const left = appendEl(body, 'div', { class: 'fleet-col fleet-col-stack-tree' });
    const right = appendEl(body, 'div', { class: 'fleet-col fleet-col-stack-summary' });

    /* vehicle selector — every vehicle comes from the fleet store, no hardcoded ids */
    appendEl(left, 'b', { text: 'Vehicle' });
    const vehicles = store.listVehicles();
    if (selectedVehicleId === null || !vehicles.has(selectedVehicleId)) {
      selectedVehicleId = vehicles.keys().next().value ?? null;
    }
    const vehicleSelect = appendEl(left, 'select');
    for (const [vid, def] of vehicles) {
      const option = appendEl(vehicleSelect, 'option', { value: vid, text: def.name ?? vid });
      if (vid === selectedVehicleId) option.selected = true;
    }
    vehicleSelect.addEventListener('change', () => {
      selectedVehicleId = vehicleSelect.value;
      selectedItemId = null;
      renderSlide('stack');
    });

    const cloneBtn = appendEl(left, 'button', {
      class: 'ui-button ui-small', type: 'button', text: 'Clone Vehicle',
    });
    cloneBtn.addEventListener('click', () => {
      const newId = ask('New vehicle id');
      if (!newId) return;
      const newName = ask('New vehicle name', newId);
      try {
        store.cloneVehicle(selectedVehicleId, newId, newName);
        selectedVehicleId = newId;
        flash('vehicle cloned', 'accent');
        renderSlide('stack');
      } catch (error) {
        flash(`clone failed: ${error.message}`, 'danger');
      }
    });

    /* stack tree */
    appendEl(left, 'b', { text: 'Stack Tree' });
    const treeWrap = appendEl(left, 'div', { class: 'fleet-stack-tree' });
    try {
      const tree = listStackTree(store.getVehicle(selectedVehicleId), store.getTemplates());
      for (const node of tree) {
        renderStackNode(treeWrap, node, 0);
      }
    } catch (error) {
      appendEl(treeWrap, 'div', { class: 'fleet-muted', text: `tree error: ${error.message}` });
    }

    /* item controls */
    const controls = appendEl(left, 'div', { class: 'fleet-stack-controls' });
    const structureSelect = appendEl(controls, 'select', { class: 'fleet-structure-select' });
    const structureIds = [...store.listStructures().keys()];
    for (const sid of structureIds) {
      appendEl(structureSelect, 'option', { value: sid, text: sid });
    }
    const addBtn = appendEl(controls, 'button', {
      class: 'ui-button ui-small', type: 'button', text: 'Add Structure',
    });
    const remBtn = appendEl(controls, 'button', {
      class: 'ui-button ui-small ui-danger', type: 'button', text: 'Remove Item',
    });
    const upBtn = appendEl(controls, 'button', {
      class: 'ui-button ui-small', type: 'button', text: 'Move Up',
    });
    const downBtn = appendEl(controls, 'button', {
      class: 'ui-button ui-small', type: 'button', text: 'Move Down',
    });

    const applyStackAction = (action) => {
      try {
        const next = mutateStack(store.getVehicle(selectedVehicleId), action);
        store.saveVehicle(next);
        flash('stack updated', 'accent');
        renderSlide('stack');
      } catch (error) {
        flash(`stack error: ${error.message}`, 'danger');
      }
    };

    addBtn.addEventListener('click', () => {
      const id = ask('item id');
      if (!id) return;
      const stage = ask('stage (e.g. s1)', 's1');
      if (!stage) return;
      const structureId = structureSelect.value || structureIds[0];
      if (!structureId) {
        flash('no structure definitions available', 'danger');
        return;
      }
      applyStackAction({
        type: 'add-item',
        item: { id, name: id, part: { structure: structureId }, stage },
      });
      selectedItemId = id;
    });

    remBtn.addEventListener('click', () => {
      if (!selectedItemId) {
        flash('select a stack item first', 'danger');
        return;
      }
      applyStackAction({ type: 'remove-item', itemId: selectedItemId });
      selectedItemId = null;
    });

    upBtn.addEventListener('click', () => {
      if (!selectedItemId) {
        flash('select a stack item first', 'danger');
        return;
      }
      applyStackAction({ type: 'move-item', itemId: selectedItemId, direction: 'up' });
    });

    downBtn.addEventListener('click', () => {
      if (!selectedItemId) {
        flash('select a stack item first', 'danger');
        return;
      }
      applyStackAction({ type: 'move-item', itemId: selectedItemId, direction: 'down' });
    });

    /* quick add from Vehicle Family members */
    appendEl(left, 'b', { text: 'Add from Family Members' });
    const familyMemberSelect = appendEl(left, 'select', { class: 'fleet-structure-select' });
    const familyMembers = [];
    for (const family of familyStore.listFamilies()) {
      for (const member of familyStore.listMembers(family.id)) {
        familyMembers.push(member);
        appendEl(familyMemberSelect, 'option', {
          value: member.id,
          text: `${member.name} · ${ROLE_LABELS[member.role] ?? member.role}`,
        });
      }
    }
    const addFamilyMemberBtn = appendEl(left, 'button', {
      class: 'ui-button ui-small', type: 'button', text: 'Add Member Item',
    });
    addFamilyMemberBtn.addEventListener('click', () => {
      const member = familyMembers.find((candidate) => candidate.id === familyMemberSelect.value);
      if (!member) {
        flash('no family members available', 'danger');
        return;
      }
      const structureId = structureIds[0];
      if (!structureId) {
        flash('no structure definitions available', 'danger');
        return;
      }
      const stage = ask('stage (e.g. s1)', member.role === 'stage' ? 's2' : 's1');
      if (!stage) return;
      applyStackAction({
        type: 'add-item',
        item: {
          id: `${member.id}-${Date.now().toString(36)}`,
          name: member.name,
          part: { structure: structureId },
          stage,
        },
      });
    });

    /* live summary */
    appendEl(right, 'b', { text: 'Vehicle Summary' });
    const summaryWrap = appendEl(right, 'div', { class: 'fleet-summary' });
    let evaluation = null;
    try {
      evaluation = evaluateVehicleStack(store.resolveVehicleData(selectedVehicleId), selectedVehicleId);
    } catch (error) {
      appendEl(summaryWrap, 'div', { class: 'fleet-muted', text: `stack error: ${error.message}` });
    }
    if (evaluation?.ok) {
      const s = evaluation.summary;
      appendEl(summaryWrap, 'div', { text: `vehicle: ${s.name ?? s.id}` });
      appendEl(summaryWrap, 'div', { text: `parts: ${s.partCount}` });
      appendEl(summaryWrap, 'div', { text: `height: ${humanize(s.heightM)} m` });
      appendEl(summaryWrap, 'div', { text: `mass: ${humanize(s.massKg)} kg` });
      appendEl(summaryWrap, 'div', { text: `TWR (SL): ${s.twrSl === null ? '–' : humanize(s.twrSl)}` });
      appendEl(summaryWrap, 'div', { text: `Δv (vac): ${humanize(s.totalDvVacMps)} m/s` });
    } else if (evaluation) {
      appendEl(summaryWrap, 'div', { class: 'fleet-muted', text: `stack error: ${evaluation.errors.join('; ')}` });
    }
  }

  function renderStackNode(parent, node, depth) {
    const indent = depth * 14;
    const row = appendEl(parent, 'div', {
      class: `fleet-stack-node${selectedItemId === node.id ? ' selected' : ''}`,
      style: `padding-left:${indent}px`,
    });
    appendEl(row, 'b', { text: node.name ?? node.id });
    appendEl(row, 'span', { class: 'fleet-muted', text: ` · ${node.partKind} · ${node.stage ?? '–'}` });
    row.addEventListener('click', () => {
      selectedItemId = node.id;
      renderSlide('stack');
    });
    if (node.attachments.length > 0) {
      const sub = appendEl(row, 'div', { class: 'fleet-stack-sub' });
      for (const child of node.attachments) {
        renderStackNode(sub, child, depth + 1);
      }
    }
  }

  /* ── Slide 3: Payloads ─────────────────────────────────────────── */

  let selectedPayloadId = null;

  function renderPayloadsSlide() {
    const box = appendEl(slideContainer, 'div', { class: 'fleet-panel fleet-payloads' });

    const head = appendEl(box, 'div', { class: 'fleet-panel-head' });
    appendEl(head, 'b', { text: 'Payloads' });

    const body = appendEl(box, 'div', { class: 'fleet-panel-body' });

    const left = appendEl(body, 'div', { class: 'fleet-col fleet-col-payload-list' });
    const right = appendEl(body, 'div', { class: 'fleet-col fleet-col-payload-form' });

    appendEl(left, 'b', { text: 'Payloads' });
    const listWrap = appendEl(left, 'div', { class: 'fleet-payload-list' });
    for (const [id, spec] of store.listPayloads()) {
      const row = appendEl(listWrap, 'div', { class: `fleet-payload-row${selectedPayloadId === id ? ' selected' : ''}` });
      appendEl(row, 'b', { text: spec.name ?? id });
      appendEl(row, 'span', { class: 'fleet-muted', text: `· ${humanize(spec.massKg)} kg · ${humanize(spec.radiusM)} m r · ${humanize(spec.lengthM)} m l` });
      row.addEventListener('click', () => {
        selectedPayloadId = id;
        renderSlide('payloads');
      });
    }

    const newBtn = appendEl(left, 'button', {
      class: 'ui-button ui-small ui-primary', type: 'button', text: 'New Payload',
    });
    newBtn.addEventListener('click', () => {
      selectedPayloadId = null;
      renderSlide('payloads');
    });

    if (selectedPayloadId) {
      const spec = store.getPayload(selectedPayloadId);
      const form = appendEl(right, 'div', { class: 'fleet-form' });
      const nameIn = appendEl(form, 'input', { type: 'text', value: spec.name ?? '' });
      const massIn = appendEl(form, 'input', { type: 'number', step: 'any', value: String(spec.massKg ?? 0) });
      const radiusIn = appendEl(form, 'input', { type: 'number', step: 'any', value: String(spec.radiusM ?? 0) });
      const lengthIn = appendEl(form, 'input', { type: 'number', step: 'any', value: String(spec.lengthM ?? 0) });
      const descIn = appendEl(form, 'textarea', { value: spec.description ?? '', rows: 3 });

      appendEl(form, 'label', { text: 'Name' });
      form.append(nameIn);
      appendEl(form, 'label', { text: 'Mass (kg)' });
      form.append(massIn);
      appendEl(form, 'label', { text: 'Radius (m)' });
      form.append(radiusIn);
      appendEl(form, 'label', { text: 'Length (m)' });
      form.append(lengthIn);
      appendEl(form, 'label', { text: 'Description' });
      form.append(descIn);

      const saveBtn = appendEl(form, 'button', {
        class: 'ui-button ui-small ui-primary', type: 'button', text: 'Save Payload',
      });
      const delBtn = appendEl(form, 'button', {
        class: 'ui-button ui-small ui-danger', type: 'button', text: 'Delete',
      });

      saveBtn.addEventListener('click', () => {
        try {
          store.savePayload({
            id: selectedPayloadId,
            name: nameIn.value || selectedPayloadId,
            massKg: Number(massIn.value) || 0,
            radiusM: Number(radiusIn.value) || 0,
            lengthM: Number(lengthIn.value) || 0,
            description: descIn.value,
          });
          flash('payload saved', 'accent');
          renderSlide('payloads');
        } catch (error) {
          flash(`save failed: ${error.message}`, 'danger');
        }
      });

      delBtn.addEventListener('click', () => {
        store.deletePayload(selectedPayloadId);
        selectedPayloadId = null;
        flash('payload deleted', 'danger');
        renderSlide('payloads');
      });
    } else {
      appendEl(right, 'div', { class: 'fleet-muted', text: 'select a payload to edit, or click New Payload' });
    }
  }

  /* ── Slide 4: Missions ─────────────────────────────────────────── */

  let selectedMissionId = null;

  function renderMissionsSlide() {
    const box = appendEl(slideContainer, 'div', { class: 'fleet-panel fleet-missions' });

    const head = appendEl(box, 'div', { class: 'fleet-panel-head' });
    appendEl(head, 'b', { text: 'Missions' });

    const body = appendEl(box, 'div', { class: 'fleet-panel-body' });

    const left = appendEl(body, 'div', { class: 'fleet-col fleet-col-mission-list' });
    const right = appendEl(body, 'div', { class: 'fleet-col fleet-col-mission-form' });

    appendEl(left, 'b', { text: 'Missions' });
    const listWrap = appendEl(left, 'div', { class: 'fleet-mission-list' });
    for (const [id, spec] of store.listMissions()) {
      const row = appendEl(listWrap, 'div', { class: `fleet-mission-row${selectedMissionId === id ? ' selected' : ''}` });
      appendEl(row, 'b', { text: spec.name ?? id });
      appendEl(row, 'span', { class: 'fleet-muted', text: ` · ${spec.vehicleId} → ${spec.siteId}` });
      row.addEventListener('click', () => {
        selectedMissionId = id;
        renderSlide('missions');
      });
    }

    const newBtn = appendEl(left, 'button', {
      class: 'ui-button ui-small ui-primary', type: 'button', text: 'New Mission',
    });
    newBtn.addEventListener('click', () => {
      selectedMissionId = null;
      renderSlide('missions');
    });

    if (selectedMissionId) {
      const spec = store.getMission(selectedMissionId);
      const form = appendEl(right, 'div', { class: 'fleet-form' });

      const vehicleOpts = [...store.listVehicles().keys()];
      const payloadOpts = [...store.listPayloads().keys()];

      appendEl(form, 'label', { text: 'Name' });
      const nameIn = appendEl(form, 'input', { type: 'text', value: spec.name ?? '' });
      form.append(nameIn);

      appendEl(form, 'label', { text: 'Vehicle Stack' });
      const vehicleIn = appendEl(form, 'select');
      for (const vid of vehicleOpts) {
        appendEl(vehicleIn, 'option', { value: vid, text: vid, selected: vid === spec.vehicleId });
      }
      form.append(vehicleIn);

      appendEl(form, 'label', { text: 'Payload' });
      const payloadIn = appendEl(form, 'select');
      appendEl(payloadIn, 'option', { value: '', text: '(none)' });
      for (const pid of payloadOpts) {
        appendEl(payloadIn, 'option', { value: pid, text: pid, selected: pid === spec.payloadId });
      }
      form.append(payloadIn);

      appendEl(form, 'label', { text: 'Launch Site' });
      const siteIn = appendEl(form, 'input', { type: 'text', value: spec.siteId ?? 'launch-f9-fl' });
      form.append(siteIn);

      appendEl(form, 'label', { text: 'Recovery Site' });
      const recIn = appendEl(form, 'input', { type: 'text', value: spec.recoverySiteId ?? '' });
      form.append(recIn);

      appendEl(form, 'label', { text: 'Starting Scenario' });
      const scenarioIn = appendEl(form, 'select', { value: spec.scenarioId ?? 'pad-ready' });
      for (const sid of ['pad-ready', 'landing-approach', 'orbit', 'apogee', 'entry-interface', 'mid-ascent', 'staging-gate']) {
        appendEl(scenarioIn, 'option', { value: sid, text: sid });
      }
      form.append(scenarioIn);

      appendEl(form, 'label', { text: 'Target Altitude (km)' });
      const altIn = appendEl(form, 'input', { type: 'number', step: 'any', value: String((spec.targetOrbit ?? {}).altitudeKm ?? 250) });
      form.append(altIn);

      appendEl(form, 'label', { text: 'Inclination (°)' });
      const incIn = appendEl(form, 'input', { type: 'number', step: 'any', value: String((spec.targetOrbit ?? {}).inclinationDeg ?? 28.5) });
      form.append(incIn);

      appendEl(form, 'label', { text: 'Eccentricity' });
      const eccIn = appendEl(form, 'input', { type: 'number', step: 'any', value: String((spec.targetOrbit ?? {}).eccentricity ?? 0) });
      form.append(eccIn);

      const saveBtn = appendEl(form, 'button', {
        class: 'ui-button ui-small ui-primary', type: 'button', text: 'Save Mission',
      });
      const delBtn = appendEl(form, 'button', {
        class: 'ui-button ui-small ui-danger', type: 'button', text: 'Delete',
      });

      saveBtn.addEventListener('click', () => {
        try {
          store.saveMission({
            id: selectedMissionId,
            name: nameIn.value || selectedMissionId,
            vehicleId: vehicleIn.value,
            payloadId: payloadIn.value || null,
            siteId: siteIn.value || 'launch-f9-fl',
            recoverySiteId: recIn.value || null,
            scenarioId: scenarioIn.value,
            targetOrbit: {
              altitudeKm: Number(altIn.value) || 250,
              inclinationDeg: Number(incIn.value) || 28.5,
              eccentricity: Number(eccIn.value) || 0,
            },
          });
          flash('mission saved', 'accent');
          renderSlide('missions');
        } catch (error) {
          flash(`save failed: ${error.message}`, 'danger');
        }
      });

      delBtn.addEventListener('click', () => {
        store.deleteMission(selectedMissionId);
        selectedMissionId = null;
        flash('mission deleted', 'danger');
        renderSlide('missions');
      });

      /* Fly This */
      const flyBtn = appendEl(form, 'button', {
        class: 'ui-button ui-small ui-danger', type: 'button', text: '🚀 Fly This',
      });
      flyBtn.addEventListener('click', () => {
        try {
          const result = store.saveLaunchHandoff(selectedMissionId);
          if (onLaunch) {
            onLaunch(result);
          } else if (globalThis.location) {
            globalThis.location.href = result.url;
          }
        } catch (error) {
          flash(`launch failed: ${error.message}`, 'danger');
        }
      });
    } else {
      appendEl(right, 'div', { class: 'fleet-muted', text: 'select a mission to edit, or click New Mission' });
    }
  }

  /* ── init ─────────────────────────────────────────────────────── */

  renderSlide(currentSlide);

  return Object.freeze({
    root,
    setSlide: (slide) => {
      if (SLIDES.includes(slide)) {
        currentSlide = slide;
        for (const [s, b] of Object.entries(tabButtons)) {
          if (b && b.classList) b.classList.toggle('active', s === slide);
        }
        renderSlide(slide);
      }
    },
    destroy: () => {
      root.replaceChildren();
      root.classList.remove('fleet-root');
    },
    get currentSlide() { return currentSlide; },
  });
}
