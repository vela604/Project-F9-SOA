// Simulation Pro Guidance panel: vehicle-scoped main guidance picker, Important-first live
// parameter editor, Apply / Reset / Engage workflow, and optional Full Difficulty noisy sensors.
// Zero DOM work at import time.

import { el } from '../../src/ui/panels/dom.js';
import {
  listMissionsForVehicle,
  getMissionMeta,
  getMissionDefaults,
  validateMissionParams,
} from '../../src/gnc/missions/registry.js';
import { diffParams } from '../../src/gnc/params/schema.js';

export const GNC_PARAMS_STORAGE_KEY = 'f9soa.gnc.params.v1';

export const FULL_DIFFICULTY_NOISE = Object.freeze({
  mode: 'estimated',
  seed: 11,
  imuAccelSigma: 0.05,
  imuGyroSigma: 0.001,
  navPosSigma: 5,
  navVelSigma: 0.1,
});

function loadSavedMap(storage) {
  if (!storage) return {};
  try {
    const raw = storage.getItem(GNC_PARAMS_STORAGE_KEY);
    const parsed = raw ? JSON.parse(raw) : null;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function saveSavedMap(storage, map) {
  if (!storage) return;
  try { storage.setItem(GNC_PARAMS_STORAGE_KEY, JSON.stringify(map)); } catch { /* ignore private mode */ }
}

function formatLabel(key, meta) {
  if (meta?.label) return meta.label;
  return key.replace(/([A-Z])/g, ' $1').replace(/^./, (c) => c.toUpperCase());
}

function formatRange(spec, meta) {
  if (typeof spec[0] === 'boolean') return '';
  const unit = meta?.unit ? ' ' + meta.unit : '';
  return spec[1] + '–' + spec[2] + unit;
}

export function createGuidancePanel({
  panel,
  anchorBtn,
  getContext,
  onEngage,
  onDisengage,
  storage = null,
  notify = () => {},
}) {
  panel.classList.add('pp-guide-panel');
  const savedAll = loadSavedMap(storage);
  const selectedByVehicle = new Map();

  let lastStructureSig = '';
  let activeMissionId = null;
  let noisySensors = Boolean(savedAll._noisySensors);
  let draftValues = {};
  let appliedOverrides = {};
  let dirty = false;
  let feedbackText = '';
  let feedbackIsError = false;
  const fieldInputs = new Map();

  const add = (parent, tag, attrs = {}) => { const n = el(parent, tag, attrs); parent.append(n); return n; };

  // Top header: vehicle pill + live status
  const head = add(panel, 'div', { class: 'pp-gnc-head' });
  const vehicleTag = add(head, 'b');
  const statusChip = add(head, 'span', { class: 'pp-chip' });

  // Vehicle-scoped main guidance list
  const listBox = add(panel, 'div', { class: 'pp-gnc-list', role: 'listbox', 'aria-label': 'Available guidance systems' });
  const descEl = add(panel, 'p', { class: 'soft pp-gnc-desc' });
  const emptyEl = add(panel, 'p', { class: 'soft pp-gnc-empty' });

  // Parameter editor container
  const paramsWrap = add(panel, 'div', { class: 'pp-gnc-params' });

  // Full-difficulty noisy sensors toggle
  const sensorRow = add(panel, 'label', { class: 'pp-gnc-toggle' });
  const sensorCheck = add(sensorRow, 'input', { type: 'checkbox' });
  sensorCheck.checked = noisySensors;
  add(sensorRow, 'span', { text: 'Noisy sensors (Full Difficulty)' });
  sensorCheck.addEventListener('change', () => {
    noisySensors = sensorCheck.checked;
    savedAll._noisySensors = noisySensors;
    saveSavedMap(storage, savedAll);
    syncDynamic();
  });

  // Feedback / validation line
  const msgEl = add(panel, 'p', { class: 'soft pp-gnc-msg' });

  // Action row: Apply, Reset, Engage/Disengage
  const actions = add(panel, 'div', { class: 'pp-row pp-gnc-actions' });
  const applyBtn = add(actions, 'button', { class: 'pp-btn', type: 'button', text: 'Apply' });
  const resetBtn = add(actions, 'button', { class: 'pp-btn', type: 'button', text: 'Reset' });
  const engageBtn = add(actions, 'button', { class: 'pp-btn pp-primary', type: 'button', text: 'Engage' });

  function getAppliedFor(missionId) {
    const raw = savedAll[missionId];
    if (!raw || typeof raw !== 'object') return {};
    const checked = validateMissionParams(missionId, raw);
    if (!checked.ok) return {};
    const meta = getMissionMeta(missionId);
    return meta?.schema ? diffParams(meta.schema, checked.values) : {};
  }

  function computeDirty(mission) {
    if (!mission?.schema) return false;
    const appliedFull = { ...getMissionDefaults(mission.id), ...appliedOverrides };
    for (const [key, spec] of Object.entries(mission.schema)) {
      const input = fieldInputs.get(key);
      if (!input) continue;
      if (typeof spec[0] === 'boolean') {
        if (input.checked !== appliedFull[key]) return true;
      } else {
        const raw = input.value.trim();
        if (raw === '' || Number(raw) !== appliedFull[key]) return true;
      }
    }
    return false;
  }

  function clearFieldErrors() {
    for (const input of fieldInputs.values()) input.classList.remove('pp-gnc-bad');
  }

  function loadMissionEditor(mission) {
    fieldInputs.clear();
    paramsWrap.replaceChildren();
    feedbackText = '';
    feedbackIsError = false;
    if (!mission) {
      appliedOverrides = {};
      draftValues = {};
      dirty = false;
      return;
    }
    appliedOverrides = getAppliedFor(mission.id);
    const defaults = getMissionDefaults(mission.id);
    draftValues = { ...defaults, ...appliedOverrides };
    dirty = false;

    const schema = mission.schema ?? {};
    const allKeys = Object.keys(schema);
    const important = (mission.importantFields ?? []).filter((k) => Object.hasOwn(schema, k));
    const importantSet = new Set(important);
    const rest = allKeys.filter((k) => !importantSet.has(k));

    const renderField = (parent, key) => {
      const spec = schema[key];
      const meta = mission.fieldMeta?.[key] ?? {};
      const row = add(parent, 'div', { class: 'pp-gnc-field' });
      const labelWrap = add(row, 'div', { class: 'pp-gnc-label' });
      const nameEl = add(labelWrap, 'span', { text: formatLabel(key, meta) });
      const rangeStr = formatRange(spec, meta);
      if (rangeStr) add(labelWrap, 'small', { text: rangeStr });

      let input;
      if (typeof spec[0] === 'boolean') {
        input = add(row, 'input', { type: 'checkbox', class: 'pp-gnc-check' });
        input.checked = Boolean(draftValues[key]);
        input.addEventListener('change', () => {
          draftValues[key] = input.checked;
          input.classList.remove('pp-gnc-bad');
          row.classList.toggle('pp-gnc-mod', input.checked !== spec[0]);
          dirty = computeDirty(mission);
          feedbackText = '';
          feedbackIsError = false;
          syncDynamic();
        });
      } else {
        input = add(row, 'input', {
          type: 'number',
          class: 'pp-gnc-num',
          step: String(meta.step ?? 'any'),
          min: String(spec[1]),
          max: String(spec[2]),
          inputmode: 'decimal',
          'aria-label': formatLabel(key, meta),
        });
        input.value = String(draftValues[key]);
        input.addEventListener('input', () => {
          const v = input.value.trim();
          draftValues[key] = v === '' ? NaN : Number(v);
          input.classList.remove('pp-gnc-bad');
          row.classList.toggle('pp-gnc-mod', Number(v) !== spec[0]);
          dirty = computeDirty(mission);
          feedbackText = '';
          feedbackIsError = false;
          syncDynamic();
        });
        input.addEventListener('keydown', (e) => {
          if (e.key === 'Enter') { e.preventDefault(); doApply(); }
        });
      }
      nameEl.title = key;
      row.classList.toggle('pp-gnc-mod', draftValues[key] !== spec[0]);
      fieldInputs.set(key, input);
    };

    if (important.length) {
      add(paramsWrap, 'div', { class: 'pp-gnc-sec', text: 'Important parameters' });
      for (const key of important) renderField(paramsWrap, key);
    }

    if (rest.length) {
      const details = add(paramsWrap, 'details', { class: 'pp-gnc-more' });
      add(details, 'summary', { text: 'All / Advanced parameters (' + rest.length + ')' });
      const groups = new Map();
      for (const key of rest) {
        const g = mission.fieldMeta?.[key]?.group ?? 'Parameters';
        if (!groups.has(g)) groups.set(g, []);
        groups.get(g).push(key);
      }
      for (const [groupName, keys] of groups) {
        add(details, 'div', { class: 'pp-gnc-sec', text: groupName });
        for (const key of keys) renderField(details, key);
      }
    }
  }

  function doApply() {
    const ctx = getContext();
    const mission = activeMissionId ? getMissionMeta(activeMissionId) : null;
    if (!mission) return false;
    clearFieldErrors();
    const candidate = {};
    for (const [key, spec] of Object.entries(mission.schema ?? {})) {
      const input = fieldInputs.get(key);
      if (!input) continue;
      if (typeof spec[0] === 'boolean') {
        candidate[key] = input.checked;
      } else {
        const raw = input.value.trim();
        candidate[key] = raw === '' ? NaN : Number(raw);
      }
    }
    const res = validateMissionParams(mission.id, candidate);
    if (!res.ok) {
      for (const err of res.errors) fieldInputs.get(err.key)?.classList.add('pp-gnc-bad');
      feedbackText = res.errors[0].message;
      feedbackIsError = true;
      syncDynamic();
      return false;
    }
    appliedOverrides = diffParams(mission.schema ?? {}, res.values);
    draftValues = { ...res.values };
    if (Object.keys(appliedOverrides).length > 0) savedAll[mission.id] = appliedOverrides;
    else delete savedAll[mission.id];
    saveSavedMap(storage, savedAll);
    dirty = false;
    const modCount = Object.keys(appliedOverrides).length;
    const engaged = Boolean(ctx.guidanceState?.engaged);
    if (engaged && ctx.clampsEngaged) {
      onDisengage();
      onEngage({ missionId: mission.id, params: { ...appliedOverrides }, noisySensors });
      feedbackText = 'Applied & reloaded (' + modCount + ' modified).';
    } else if (engaged) {
      feedbackText = 'Applied (' + modCount + ' modified) — re-engage or Reset to fly new params.';
    } else {
      feedbackText = modCount > 0 ? 'Applied (' + modCount + ' modified).' : 'Applied (defaults).';
    }
    feedbackIsError = false;
    notify(feedbackText);
    syncDynamic();
    return true;
  }

  function doReset() {
    const mission = activeMissionId ? getMissionMeta(activeMissionId) : null;
    if (!mission) return;
    delete savedAll[mission.id];
    saveSavedMap(storage, savedAll);
    loadMissionEditor(mission);
    feedbackText = 'Reset to defaults.';
    feedbackIsError = false;
    notify(feedbackText);
    syncDynamic();
  }

  function doEngageToggle() {
    const ctx = getContext();
    if (ctx.guidanceState?.engaged) {
      onDisengage();
      feedbackText = 'Guidance disengaged.';
      feedbackIsError = false;
      syncDynamic();
      return;
    }
    if (!activeMissionId) return;
    if (dirty) {
      feedbackText = 'Unapplied edits — click Apply first (or Reset).';
      feedbackIsError = true;
      syncDynamic();
      return;
    }
    onEngage({ missionId: activeMissionId, params: { ...appliedOverrides }, noisySensors });
    feedbackText = '';
    feedbackIsError = false;
    syncDynamic();
  }

  applyBtn.addEventListener('click', doApply);
  resetBtn.addEventListener('click', doReset);
  engageBtn.addEventListener('click', doEngageToggle);

  function rebuildIfNeeded() {
    const ctx = getContext();
    const missions = listMissionsForVehicle(ctx.vehicleId, ctx.descriptor);
    const sig = ctx.vehicleId + '|' + missions.map((m) => m.id + ':' + (m.stackReady ? 1 : 0)).join(',');
    if (sig === lastStructureSig) return missions;
    lastStructureSig = sig;

    vehicleTag.textContent = ctx.vehicleName || ctx.vehicleId || 'Vehicle';
    const preferred = selectedByVehicle.get(ctx.vehicleId);
    if (missions.some((m) => m.id === preferred)) activeMissionId = preferred;
    else if (!missions.some((m) => m.id === activeMissionId)) activeMissionId = missions[0]?.id ?? null;
    if (activeMissionId) selectedByVehicle.set(ctx.vehicleId, activeMissionId);

    listBox.replaceChildren();
    const hasAny = missions.length > 0;
    listBox.hidden = !hasAny;
    descEl.hidden = !hasAny;
    paramsWrap.hidden = !hasAny;
    sensorRow.hidden = !hasAny;
    emptyEl.hidden = hasAny;

    if (!hasAny) {
      emptyEl.textContent = 'No main guidance systems available for ' + (ctx.vehicleName || ctx.vehicleId) + ' yet.';
      loadMissionEditor(null);
      return missions;
    }

    for (const m of missions) {
      const item = add(listBox, 'button', { class: 'pp-btn pp-gnc-item', type: 'button', role: 'option', text: m.name });
      item.dataset.id = m.id;
      item.setAttribute('aria-selected', String(m.id === activeMissionId));
      item.addEventListener('click', () => {
        if (m.id === activeMissionId) return;
        activeMissionId = m.id;
        selectedByVehicle.set(ctx.vehicleId, activeMissionId);
        for (const child of listBox.children) {
          child.setAttribute('aria-selected', String(child.dataset.id === activeMissionId));
        }
        const chosen = missions.find((x) => x.id === activeMissionId);
        descEl.textContent = (chosen?.description ?? '') + (chosen?.stackReady ? '' : ' (Note: current scenario is not a full S1+S2 stack.)');
        loadMissionEditor(chosen);
        syncDynamic();
      });
    }
    const chosen = missions.find((x) => x.id === activeMissionId) ?? missions[0];
    descEl.textContent = chosen.description + (chosen.stackReady ? '' : ' (Note: current scenario is not a full S1+S2 stack.)');
    loadMissionEditor(chosen);
    return missions;
  }

  function syncDynamic() {
    const ctx = getContext();
    const g = ctx.guidanceState ?? { engaged: false, id: null, phase: null };
    const hasMission = Boolean(activeMissionId);
    const modCount = Object.keys(appliedOverrides).length;

    anchorBtn.classList.toggle('pp-on', Boolean(g.engaged));
    engageBtn.disabled = !hasMission && !g.engaged;
    engageBtn.textContent = g.engaged ? 'Disengage' : 'Engage';
    engageBtn.setAttribute('aria-pressed', String(Boolean(g.engaged)));
    engageBtn.classList.toggle('pp-primary', !dirty || Boolean(g.engaged));

    applyBtn.disabled = !hasMission;
    applyBtn.classList.toggle('pp-primary', dirty && hasMission);
    applyBtn.textContent = dirty ? 'Apply*' : 'Apply';
    resetBtn.disabled = !hasMission || (modCount === 0 && !dirty);

    if (g.engaged) {
      statusChip.textContent = g.failedBodies?.length ? 'Fault' : ('Engaged: ' + (g.phase ?? g.id));
      statusChip.dataset.kind = g.failedBodies?.length ? 'lost' : 'good';
    } else if (!hasMission) {
      statusChip.textContent = 'Unavailable';
      statusChip.dataset.kind = 'split';
    } else if (dirty) {
      statusChip.textContent = 'Unapplied edits';
      statusChip.dataset.kind = 'split';
    } else {
      statusChip.textContent = modCount > 0 ? ('Ready (' + modCount + ' tuned)') : 'Ready';
      delete statusChip.dataset.kind;
    }

    msgEl.textContent = feedbackText;
    msgEl.classList.toggle('pp-gnc-err', feedbackIsError);
    msgEl.hidden = !feedbackText;
  }

  function sync() {
    rebuildIfNeeded();
    syncDynamic();
  }

  function onVehicleChange() {
    lastStructureSig = '';
    feedbackText = '';
    feedbackIsError = false;
    sync();
  }

  return { sync, onVehicleChange };
}
