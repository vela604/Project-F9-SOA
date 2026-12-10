/**
 * S20 Fleet DOM Shell — 4-slide Fleet workspace.
 *
 * Mounts the Parts Editor, Stack Builder, Payloads, and Missions slides into `root`.
 * Every created DOM node is appended to its parent (no orphaned elements).
 * Pure rendering layer: all data flows through `store`; `onLaunch` receives the handoff result.
 */

import { el } from '../panels/dom.js';
import { buildSchemaFields, validatePartParams, previewPartMass } from '../fleet/part-editor.js';
import { listStackTree, mutateStack, injectPayloadIntoVehicle, evaluateVehicleStack } from '../fleet/stack-editor.js';

const SLIDES = Object.freeze(['parts', 'stack', 'payloads', 'missions']);
const SLIDE_LABELS = Object.freeze({
  parts: 'Parts',
  stack: 'Stack Builder',
  payloads: 'Payloads',
  missions: 'Missions',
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
 * Mount the Fleet page into `root`.
 * @param {object} options
 * @param {Element} options.root  container element
 * @param {object} options.store  createFleetStore() result
 * @param {object|null} options.sites  sites registry
 * @param {function|null} options.onLaunch  called with { key, url, handoff } on "Fly This"
 */
export function mountFleetPage({ root, store, sites = null, onLaunch = null }) {
  const doc = root.ownerDocument ?? globalThis.document;
  root.replaceChildren();
  root.className = 'fleet-root';

  let currentSlide = 'parts';

  /* ── top nav ───────────────────────────────────────────────────── */

  const nav = appendEl(root, 'nav', { class: 'fleet-nav' });
  const brand = appendEl(nav, 'div', { class: 'fleet-brand' });
  appendEl(brand, 'b', { text: 'F9 · Fleet' });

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
  const exportBtn = appendEl(navActions, 'button', {
    class: 'ui-button ui-small', type: 'button', text: 'Export JSON',
  });
  const importBtn = appendEl(navActions, 'button', {
    class: 'ui-button ui-small', type: 'button', text: 'Import JSON',
  });
  const controlRoomLink = appendEl(navActions, 'a', {
    class: 'ui-button ui-small', href: 'sim-full.html', text: 'Control Room →',
  });

  exportBtn.addEventListener('click', () => {
    try {
      const json = store.exportFleetJson();
      download(doc, 'f9-fleet.json', json, 'application/json');
    } catch (error) {
      flash(doc, `export failed: ${error.message}`, 'danger');
    }
  });

  importBtn.addEventListener('click', () => {
    const json = prompt?.('Paste fleet JSON');
    if (!json) return;
    try {
      store.importFleetJson(json);
      flash(doc, 'fleet imported', 'accent');
      renderSlide(currentSlide);
    } catch (error) {
      flash(doc, `import failed: ${error.message}`, 'danger');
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
    if (slide === 'parts') renderPartsSlide();
    else if (slide === 'stack') renderStackSlide();
    else if (slide === 'payloads') renderPayloadsSlide();
    else if (slide === 'missions') renderMissionsSlide();
  }

  /* ── Slide 1: Parts Editor ─────────────────────────────────────── */

  let selectedPartId = null;

  function renderPartsSlide() {
    console.log('DEBUG renderPartsSlide: parts count =', store.listParts().size);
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
          renderPartsSlide();
        });
      }
    }

    const newBtn = appendEl(left, 'button', {
      class: 'ui-button ui-small ui-primary', type: 'button', text: 'New Part',
    });
    newBtn.addEventListener('click', () => {
      selectedPartId = null;
      renderPartsSlide();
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
        const rawValues = {};
        for (const [key, input] of inputs) {
          if (input.type === 'checkbox') rawValues[key] = input.checked;
          else rawValues[key] = input.value === '' ? undefined : Number(input.value);
        }
        try {
          const result = validatePartParams(def, rawValues, { useDisplayUnits: true });
          if (!result.ok) {
            errOut.textContent = result.errors.map((e) => e.message).join(' · ');
            return;
          }
          const next = { ...def, id: def.id, params: { ...def.params, ...result.values } };
          store.savePart(next);
          errOut.textContent = '';
          flash(doc, 'part saved', 'accent');
          renderPartsSlide();
        } catch (error) {
          errOut.textContent = String(error?.message ?? error);
        }
      });

      resetBtn.addEventListener('click', () => {
        renderPartsSlide();
      });

      delBtn.addEventListener('click', () => {
        store.resetPart(selectedPartId);
        selectedPartId = null;
        flash(doc, 'part deleted', 'danger');
        renderPartsSlide();
      });

      /* preview */
      const preview = appendEl(right, 'div', { class: 'fleet-preview' });
      appendEl(preview, 'b', { text: 'Mass Preview' });
      try {
        const rawValues = {};
        for (const [key, input] of inputs) {
          if (input.type === 'checkbox') rawValues[key] = input.checked;
          else rawValues[key] = input.value === '' ? undefined : Number(input.value);
        }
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

  let selectedVehicleId = 'f9b5';

  function renderStackSlide() {
    const box = appendEl(slideContainer, 'div', { class: 'fleet-panel fleet-stack' });

    const head = appendEl(box, 'div', { class: 'fleet-panel-head' });
    appendEl(head, 'b', { text: 'Stack Builder' });

    const body = appendEl(box, 'div', { class: 'fleet-panel-body' });

    const left = appendEl(body, 'div', { class: 'fleet-col fleet-col-stack-tree' });
    const right = appendEl(body, 'div', { class: 'fleet-col fleet-col-stack-summary' });

    /* vehicle selector */
    appendEl(left, 'b', { text: 'Vehicle' });
    const vehicleSelect = appendEl(left, 'select');
    const allVehicles = new Map();
    const baseVehicles = store.listVehicles();
    // Also show built-in vehicles from store's base data by listing custom only; show f9b5/fh/legacy options
    for (const vid of ['f9b5', 'fh', 'legacy', ...store.listVehicles().keys()]) {
      if (allVehicles.has(vid)) continue;
      allVehicles.set(vid, vid);
    }
    for (const vid of allVehicles.keys()) {
      const option = appendEl(vehicleSelect, 'option', { value: vid, text: vid });
      if (vid === selectedVehicleId) option.selected = true;
    }
    vehicleSelect.addEventListener('change', () => {
      selectedVehicleId = vehicleSelect.value;
      renderStackSlide();
    });

    const cloneBtn = appendEl(left, 'button', {
      class: 'ui-button ui-small', type: 'button', text: 'Clone Vehicle',
    });
    cloneBtn.addEventListener('click', () => {
      const newId = prompt?.('New vehicle id');
      if (!newId) return;
      const newName = prompt?.('New vehicle name', newId);
      try {
        store.cloneVehicle(selectedVehicleId, newId, newName);
        selectedVehicleId = newId;
        flash(doc, 'vehicle cloned', 'accent');
        renderStackSlide();
      } catch (error) {
        flash(doc, `clone failed: ${error.message}`, 'danger');
      }
    });

    /* stack tree */
    appendEl(left, 'b', { text: 'Stack Tree' });
    const treeWrap = appendEl(left, 'div', { class: 'fleet-stack-tree' });
    try {
      const tree = listStackTree(store.getVehicle(selectedVehicleId), {});
      for (const node of tree) {
        renderStackNode(treeWrap, node, 0);
      }
    } catch (error) {
      appendEl(treeWrap, 'div', { class: 'fleet-muted', text: `tree error: ${error.message}` });
    }

    /* item controls */
    const controls = appendEl(left, 'div', { class: 'fleet-stack-controls' });
    const addBtn = appendEl(controls, 'button', {
      class: 'ui-button ui-small', type: 'button', text: 'Add Structure/Body',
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

    let selectedItemId = null;
    addBtn.addEventListener('click', () => {
      const id = prompt?.('item id');
      if (!id) return;
      const stage = prompt?.('stage (e.g. s1)', 's1');
      if (!stage) return;
      try {
        const next = mutateStack(store.getVehicle(selectedVehicleId), {
          type: 'add-item',
          item: { id, name: id, part: { structure: 'f9b5-interstage' }, stage },
        });
        store.saveVehicle(next);
        selectedItemId = id;
        flash(doc, 'item added', 'accent');
        renderStackSlide();
      } catch (error) {
        flash(doc, `add failed: ${error.message}`, 'danger');
      }
    });

    /* summary */
    appendEl(right, 'b', { text: 'Vehicle Summary' });
    const summaryWrap = appendEl(right, 'div', { class: 'fleet-summary' });
    try {
      const baseData = { structures: [], vehicles: [] };
      // We can't easily rebuild full data here from store alone; show static placeholder
      appendEl(summaryWrap, 'div', { text: `vehicle: ${selectedVehicleId}` });
      appendEl(summaryWrap, 'div', { class: 'fleet-muted', text: 'open full data view for live report' });
    } catch (error) {
      appendEl(summaryWrap, 'div', { class: 'fleet-muted', text: `summary error: ${error.message}` });
    }

    const evalBtn = appendEl(right, 'button', {
      class: 'ui-button ui-small ui-primary', type: 'button', text: 'Evaluate Stack',
    });
    const evalOut = appendEl(right, 'div', { class: 'fleet-eval' });
    evalBtn.addEventListener('click', () => {
      try {
        // Need full base data for evaluation; show placeholder
        evalOut.textContent = 'use fleet store with base data for live evaluation';
      } catch (error) {
        evalOut.textContent = `eval error: ${error.message}`;
      }
    });
  }

  function renderStackNode(parent, node, depth) {
    const indent = depth * 14;
    const row = appendEl(parent, 'div', {
      class: 'fleet-stack-node',
      style: `padding-left:${indent}px`,
    });
    appendEl(row, 'b', { text: node.name ?? node.id });
    appendEl(row, 'span', { class: 'fleet-muted', text: ` · ${node.partKind} · ${node.stage ?? '–'}` });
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
        renderPayloadsSlide();
      });
    }

    const newBtn = appendEl(left, 'button', {
      class: 'ui-button ui-small ui-primary', type: 'button', text: 'New Payload',
    });
    newBtn.addEventListener('click', () => {
      selectedPayloadId = null;
      renderPayloadsSlide();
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
          flash(doc, 'payload saved', 'accent');
          renderPayloadsSlide();
        } catch (error) {
          flash(doc, `save failed: ${error.message}`, 'danger');
        }
      });

      delBtn.addEventListener('click', () => {
        store.deletePayload(selectedPayloadId);
        selectedPayloadId = null;
        flash(doc, 'payload deleted', 'danger');
        renderPayloadsSlide();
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
        renderMissionsSlide();
      });
    }

    const newBtn = appendEl(left, 'button', {
      class: 'ui-button ui-small ui-primary', type: 'button', text: 'New Mission',
    });
    newBtn.addEventListener('click', () => {
      selectedMissionId = null;
      renderMissionsSlide();
    });

    if (selectedMissionId) {
      const spec = store.getMission(selectedMissionId);
      const form = appendEl(right, 'div', { class: 'fleet-form' });

      const vehicleOpts = [...store.listVehicles().keys(), 'f9b5', 'fh', 'legacy'];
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
          flash(doc, 'mission saved', 'accent');
          renderMissionsSlide();
        } catch (error) {
          flash(doc, `save failed: ${error.message}`, 'danger');
        }
      });

      delBtn.addEventListener('click', () => {
        store.deleteMission(selectedMissionId);
        selectedMissionId = null;
        flash(doc, 'mission deleted', 'danger');
        renderMissionsSlide();
      });

      /* Fly This */
      const flyBtn = appendEl(form, 'button', {
        class: 'ui-button ui-small ui-danger', type: 'button', text: '🚀 FLY THIS',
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
          flash(doc, `launch failed: ${error.message}`, 'danger');
        }
      });
    } else {
      appendEl(right, 'div', { class: 'fleet-muted', text: 'select a mission to edit, or click New Mission' });
    }
  }

  /* ── init ─────────────────────────────────────────────────────── */

  renderSlide('parts');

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
    get currentSlide() { return currentSlide; },
  });
}
