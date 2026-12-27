/**
 * ZADS-6B unified bottom Deck: Vehicle · Systems · Log tabs plus the Honest Spec Plate.
 *
 * Pure DOM + FlightPort/commands only. Zero src/sim/ imports.
 */

import { el } from '../../panels/dom.js';
import { formatMet } from '../select.js';
import { resolvePrimaryEngines } from './controls.js';

export const DECK_STATES = Object.freeze(['closed', 'peek', 'half', 'full']);
export const SCENARIO_CHOICES = Object.freeze([
  'pad-ready',
  'mid-ascent',
  'staging-gate',
  'apogee',
  'entry-interface',
  'orbit',
  'landing-approach',
]);
export const CAMERA_CHOICES = Object.freeze([
  Object.freeze({ id: 'orbit', label: 'ORBIT', mode: 'orbit' }),
  Object.freeze({ id: 'chase', label: 'CHASE', mode: 'chase' }),
  Object.freeze({ id: 'pad', label: 'PAD', mode: 'pad' }),
  Object.freeze({ id: 'tower', label: 'TOWER', mode: 'ground-tracking' }),
  Object.freeze({ id: 'onboard', label: 'ONBOARD', mode: 'onboard' }),
  Object.freeze({ id: 'cinematic', label: 'CINEMATIC', mode: 'cinematic' }),
  Object.freeze({ id: 'planet', label: 'PLANET', mode: null, view: 'planet' }),
]);
export const QUALITY_CHOICES = Object.freeze(['low', 'medium', 'high', 'ultra']);
export const ACTUATOR_CHOICES = Object.freeze(['clamps', 'legs', 'fins', 'fairing']);

const MAX_LOG_ROWS = 40;
const FALLBACK_VEHICLES = Object.freeze([
  Object.freeze({ id: 'f9b5', label: 'Falcon 9 Block 5' }),
  Object.freeze({ id: 'fh', label: 'Falcon Heavy' }),
  Object.freeze({ id: 'legacy', label: 'Legacy rocket (booster + nose cone)' }),
]);
const ACTUATOR_LABELS = Object.freeze({
  clamps: 'CLAMPS',
  legs: 'LEGS',
  fins: 'GRID FINS',
  fairing: 'FAIRING',
});
const MASS_LABELS = Object.freeze({
  skirt: 'Engine section',
  engine: 'Engines',
  tank: 'Tanks / propellant',
  legs: 'Landing legs',
  interstage: 'Interstage',
  gridfin: 'Grid fins',
  rcs: 'RCS',
  adapter: 'Payload adapter',
  fairing: 'Fairing',
  payload: 'Payload',
});
const MASS_BASIS = Object.freeze({
  skirt: 'design_assumption: structural mass model',
  engine: 'derived: TWR model from literature',
  tank: 'assumption: approx. published propellant load; geometry mass model',
  legs: 'design_assumption: structural mass model',
  interstage: 'design_assumption: structural mass model',
  gridfin: 'assumption: mass, size and solidity are not published',
  rcs: 'assumption: mass and placement are not published',
  adapter: 'design_assumption: structural mass model',
  fairing: 'design_assumption: structural mass model',
  payload: 'assumption: generic reference payload',
});
const NOT_PUBLISHED = 'Not published';

function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

function setText(node, text) {
  const value = String(text ?? '');
  if (node.textContent !== value) node.textContent = value;
}

function setStyle(node, name, value) {
  if (!node?.style) return;
  if (typeof node.style.setProperty === 'function') node.style.setProperty(name, value);
  else node.style[name] = value;
}

function clampPct(value) {
  return Math.max(0, Math.min(100, value));
}

/** Map a provenance kind/basis string to the Honest Spec Plate symbol. */
export function provenanceSymbol(kind) {
  const value = String(kind ?? '').trim().toLowerCase();
  if (!value) return NOT_PUBLISHED;
  if (/(computed|derived|correlation)/.test(value)) return '◐';
  if (/(estimate|design_assumption|assumption|approx|legacy|override)/.test(value)) return '○';
  if (/(measured|datasheet|literature|published)/.test(value)) return '●';
  return NOT_PUBLISHED;
}

function formatKg(value) {
  return isFiniteNumber(value) ? `${value.toFixed(1)} kg` : '—';
}

function formatPct(current, capacity) {
  if (!isFiniteNumber(current) || !isFiniteNumber(capacity) || capacity <= 0) return '—';
  return `${Math.round(clampPct((current / capacity) * 100))}%`;
}

export function createDeckWidget(doc, {
  port,
  commands = null,
  store = null,
  now = () => Date.now(),
} = {}) {
  if (!port) {
    throw new TypeError('createDeckWidget: a FlightPort is required');
  }
  const host = { ownerDocument: doc };
  const win = doc?.defaultView ?? globalThis.window ?? null;
  const controllerOf = () => (typeof port.getController === 'function' ? port.getController() : null);
  const safeNow = (value) => (isFiniteNumber(value) ? value : now());

  const element = el(host, 'section', {
    class: 'z6b-deck',
    dataset: { state: 'peek', tab: 'vehicle' },
    'aria-label': 'Flight deck',
  });

  const handleBtn = el(host, 'button', {
    class: 'z6b-deck-handle',
    type: 'button',
    'aria-label': 'Resize flight deck',
  });
  const handlePill = el(host, 'span', { class: 'z6b-deck-handle-pill', text: 'DECK' });
  handleBtn.append(handlePill);

  const tabRow = el(host, 'div', { class: 'z6b-deck-tabs', role: 'tablist', 'aria-label': 'Deck tabs' });
  const tabRefs = new Map();
  for (const [id, label] of [['vehicle', 'Vehicle'], ['systems', 'Systems'], ['log', 'Log']]) {
    const btn = el(host, 'button', {
      class: 'z6b-deck-tab',
      type: 'button',
      role: 'tab',
      text: label,
      dataset: { tab: id },
    });
    btn.addEventListener('click', () => {
      selectTab(id);
      if (deckState === 'peek' || deckState === 'closed') setDeckState('half');
    });
    tabRow.append(btn);
    tabRefs.set(id, btn);
  }
  const topRow = el(host, 'div', { class: 'z6b-deck-top' });
  topRow.append(handleBtn, tabRow);

  const body = el(host, 'div', { class: 'z6b-deck-body' });

  // ── Vehicle panel ────────────────────────────────────────────────────
  const vehiclePanel = el(host, 'div', {
    class: 'z6b-deck-panel',
    dataset: { panel: 'vehicle' },
    role: 'tabpanel',
  });
  const vehicleRow = el(host, 'div', { class: 'z6b-deck-row z6b-vehicle-row' });
  const scenarioRow = el(host, 'div', { class: 'z6b-deck-row z6b-scenario-row' });
  const vehicleHeading = el(host, 'div', { class: 'z6b-deck-heading', text: 'Vehicle · Scenario' });
  const cameraHeading = el(host, 'div', { class: 'z6b-deck-heading', text: 'Camera' });
  const cameraRow = el(host, 'div', { class: 'z6b-deck-row z6b-camera-row' });
  const actuatorHeading = el(host, 'div', { class: 'z6b-deck-heading', text: 'Actuators' });
  const actuatorRow = el(host, 'div', { class: 'z6b-deck-row z6b-actuator-row' });
  const deckStatus = el(host, 'div', { class: 'z6b-deck-status hidden', text: '' });
  const specOpenBtn = el(host, 'button', {
    class: 'z6b-spec-open',
    type: 'button',
    text: 'Spec Plate',
    'aria-label': 'Open Honest Spec Plate',
  });
  specOpenBtn.addEventListener('click', () => openSpecPlate());
  vehiclePanel.append(
    vehicleHeading,
    vehicleRow,
    scenarioRow,
    specOpenBtn,
    cameraHeading,
    cameraRow,
    actuatorHeading,
    actuatorRow,
    deckStatus,
  );

  // ── Systems panel ────────────────────────────────────────────────────
  const systemsPanel = el(host, 'div', {
    class: 'z6b-deck-panel hidden',
    dataset: { panel: 'systems' },
    role: 'tabpanel',
  });
  const systemsHeading = el(host, 'div', { class: 'z6b-deck-heading', text: 'Propellant & Engines' });
  function makeResourceRow(key, label) {
    const row = el(host, 'div', { class: 'z6b-sys-row', dataset: { resource: key } });
    const name = el(host, 'span', { class: 'z6b-sys-label', text: label });
    const kg = el(host, 'span', { class: 'z6b-sys-kg', text: '—' });
    const pct = el(host, 'span', { class: 'z6b-sys-pct', text: '—' });
    const bar = el(host, 'div', { class: 'z6b-sys-bar' });
    const fill = el(host, 'div', { class: 'z6b-sys-fill' });
    bar.append(fill);
    const head = el(host, 'div', { class: 'z6b-sys-head' });
    head.append(name, kg, pct);
    row.append(head, bar);
    return { row, name, kg, pct, bar, fill };
  }
  const resourceRows = {
    lox: makeResourceRow('lox', 'LOX'),
    rp1: makeResourceRow('rp1', 'RP-1'),
    gn2: makeResourceRow('gn2', 'GN2 RCS'),
  };
  const engineBox = el(host, 'div', { class: 'z6b-sys-engine-box' });
  const engineCountEl = el(host, 'span', { class: 'z6b-sys-engine-count', text: '0 active' });
  const engineLimitsEl = el(host, 'span', { class: 'z6b-sys-engine-limits', text: 'THR —' });
  engineBox.append(engineCountEl, engineLimitsEl);
  const qualityHeading = el(host, 'div', { class: 'z6b-deck-heading', text: 'Quality / FX' });
  const qualityRow = el(host, 'div', { class: 'z6b-deck-row z6b-quality-row' });
  const qualityButtons = new Map();
  for (const name of QUALITY_CHOICES) {
    const btn = el(host, 'button', {
      class: 'z6b-quality-btn',
      type: 'button',
      text: name.toUpperCase(),
      dataset: { quality: name },
    });
    btn.addEventListener('click', () => selectQuality(name));
    qualityRow.append(btn);
    qualityButtons.set(name, btn);
  }
  systemsPanel.append(
    systemsHeading,
    resourceRows.lox.row,
    resourceRows.rp1.row,
    resourceRows.gn2.row,
    engineBox,
    qualityHeading,
    qualityRow,
  );

  // ── Log panel ────────────────────────────────────────────────────────
  const logPanel = el(host, 'div', {
    class: 'z6b-deck-panel hidden',
    dataset: { panel: 'log' },
    role: 'tabpanel',
  });
  const logHeading = el(host, 'div', { class: 'z6b-deck-heading', text: 'Mission Log · Acks' });
  const logList = el(host, 'div', { class: 'z6b-log-list', 'aria-live': 'polite' });
  logPanel.append(logHeading, logList);

  body.append(vehiclePanel, systemsPanel, logPanel);

  // ── Honest Spec Plate ────────────────────────────────────────────────
  const specPlate = el(host, 'div', {
    class: 'z6b-spec-plate hidden',
    role: 'dialog',
    'aria-label': 'Honest Spec Plate',
  });
  const specHead = el(host, 'div', { class: 'z6b-spec-head' });
  const specTitle = el(host, 'span', { class: 'z6b-spec-title', text: 'HONEST SPEC PLATE' });
  const specClose = el(host, 'button', {
    class: 'z6b-spec-close',
    type: 'button',
    text: 'Close',
    'aria-label': 'Close Honest Spec Plate',
  });
  specClose.addEventListener('click', () => closeSpecPlate());
  specHead.append(specTitle, specClose);
  const specContent = el(host, 'div', { class: 'z6b-spec-content' });
  specPlate.append(specHead, specContent);

  element.append(topRow, body, specPlate);

  // ── State ────────────────────────────────────────────────────────────
  let deckState = 'peek';
  let activeTab = 'vehicle';
  let specOpen = false;
  let lastTelemetry = null;
  let lastModel = null;
  let lastEpoch = null;
  let lastEpochReason = null;
  let selectedVehicle = null;
  let selectedScenario = null;
  let selectedCameraChoice = 'orbit';
  let selectedViewMode = 'local';
  let selectedQuality = 'medium';
  let qualitySynced = false;
  let cameraSynced = false;
  let vehicleSignature = '';
  let specSignature = '';
  const vehicleButtons = new Map();
  const scenarioButtons = new Map();
  const cameraButtons = new Map();
  const actuatorRefs = new Map();
  const seenAckSeqs = new Set();
  const seenEventKeys = new Set();
  const feedRows = [];

  function getController() {
    try { return controllerOf(); } catch { return null; }
  }

  function setStatus(message) {
    if (!message) {
      deckStatus.classList.add('hidden');
      setText(deckStatus, '');
      return;
    }
    setText(deckStatus, message);
    deckStatus.classList.remove('hidden');
  }

  function normalizedDeckState(next) {
    return DECK_STATES.includes(next) ? next : 'peek';
  }

  function setDeckState(next) {
    deckState = normalizedDeckState(next);
    element.dataset.state = deckState;
    for (const state of DECK_STATES) element.classList.toggle(`is-${state}`, state === deckState);
    handleBtn.dataset.state = deckState;
    return deckState;
  }

  function cycleDeckState() {
    const index = DECK_STATES.indexOf(deckState);
    return setDeckState(DECK_STATES[(index + 1) % DECK_STATES.length]);
  }
  handleBtn.addEventListener('click', () => cycleDeckState());

  function selectTab(tab) {
    activeTab = ['vehicle', 'systems', 'log'].includes(tab) ? tab : 'vehicle';
    element.dataset.tab = activeTab;
    for (const [id, btn] of tabRefs) {
      const active = id === activeTab;
      btn.classList.toggle('is-active', active);
      btn.dataset.active = active ? '1' : '0';
    }
    for (const panel of [vehiclePanel, systemsPanel, logPanel]) {
      panel.classList.toggle('hidden', panel.dataset.panel !== activeTab);
    }
    return activeTab;
  }

  // ── Vehicle & scenario selectors ─────────────────────────────────────
  function vehicleChoices() {
    const controller = getController();
    const raw = controller?.data?.vehicles?.vehicles;
    if (Array.isArray(raw) && raw.length > 0) {
      return raw.map((entry) => ({
        id: String(entry.id),
        label: String(entry.name ?? entry.id),
      }));
    }
    return FALLBACK_VEHICLES.map((entry) => ({ ...entry }));
  }

  function buildVehicleButtons(choices) {
    vehicleButtons.clear();
    const nodes = [];
    for (const choice of choices) {
      const btn = el(host, 'button', {
        class: 'z6b-veh-btn',
        type: 'button',
        text: choice.label,
        dataset: { vehicleId: choice.id },
      });
      btn.addEventListener('click', () => reloadScenario(selectedScenario, choice.id));
      nodes.push(btn);
      vehicleButtons.set(choice.id, btn);
    }
    vehicleRow.replaceChildren(...nodes);
    vehicleSignature = choices.map((choice) => `${choice.id}:${choice.label}`).join('|');
  }

  function buildScenarioButtons() {
    scenarioButtons.clear();
    const nodes = [];
    for (const id of SCENARIO_CHOICES) {
      const btn = el(host, 'button', {
        class: 'z6b-scn-btn',
        type: 'button',
        text: id,
        dataset: { scenarioId: id },
      });
      btn.addEventListener('click', () => reloadScenario(id, selectedVehicle));
      nodes.push(btn);
      scenarioButtons.set(id, btn);
    }
    scenarioRow.replaceChildren(...nodes);
  }

  function syncSelectorsFromController() {
    const controller = getController();
    const manifest = controller?.sim?.manifest ?? null;
    if (!selectedVehicle) {
      selectedVehicle = controller?.vehicleId ?? manifest?.vehicleId ?? 'f9b5';
    }
    if (!selectedScenario) {
      selectedScenario = controller?.scenarioId ?? manifest?.scenarioId ?? 'pad-ready';
    }
    if (vehicleSignature === '') buildVehicleButtons(vehicleChoices());
    if (scenarioButtons.size === 0) buildScenarioButtons();
  }

  function reloadScenario(scenarioId, vehicleId) {
    const nextScenario = SCENARIO_CHOICES.includes(scenarioId) ? scenarioId : (selectedScenario ?? 'pad-ready');
    const nextVehicle = String(vehicleId ?? selectedVehicle ?? 'f9b5');
    selectedScenario = nextScenario;
    selectedVehicle = nextVehicle;
    const controller = getController();
    if (controller && typeof controller.loadScenario === 'function') {
      try {
        controller.loadScenario(nextScenario, { vehicleId: nextVehicle });
        setStatus('');
      } catch (error) {
        setStatus(String(error?.message ?? error ?? 'Scenario load failed'));
      }
    } else {
      setStatus('Scenario loader unavailable');
    }
    renderSelectorStates();
    return { scenarioId: selectedScenario, vehicleId: selectedVehicle };
  }

  function renderSelectorStates() {
    for (const [id, btn] of vehicleButtons) {
      const active = id === selectedVehicle;
      btn.classList.toggle('is-active', active);
      btn.dataset.active = active ? '1' : '0';
    }
    for (const [id, btn] of scenarioButtons) {
      const active = id === selectedScenario;
      btn.classList.toggle('is-active', active);
      btn.dataset.active = active ? '1' : '0';
    }
  }

  // ── Camera & quality ─────────────────────────────────────────────────
  function buildCameraButtons() {
    cameraButtons.clear();
    const nodes = [];
    for (const choice of CAMERA_CHOICES) {
      const btn = el(host, 'button', {
        class: 'z6b-cam-btn',
        type: 'button',
        text: choice.label,
        dataset: { cameraChoice: choice.id, cameraMode: choice.mode ?? 'planet' },
      });
      btn.addEventListener('click', () => selectCamera(choice.id));
      nodes.push(btn);
      cameraButtons.set(choice.id, btn);
    }
    cameraRow.replaceChildren(...nodes);
  }

  function syncCameraFromEngine() {
    if (cameraSynced) return;
    cameraSynced = true;
    const engine = getController()?.renderEngine;
    try {
      const view = typeof engine?.getViewMode === 'function' ? engine.getViewMode() : null;
      if (view === 'planet') {
        selectedViewMode = 'planet';
        selectedCameraChoice = 'planet';
        return;
      }
      const mode = typeof engine?.getCameraMode === 'function' ? engine.getCameraMode() : null;
      if (mode === 'ground-tracking') selectedCameraChoice = 'tower';
      else if (CAMERA_CHOICES.some((choice) => choice.id === mode)) selectedCameraChoice = mode;
    } catch { /* ignore engine read errors */ }
  }

  function selectCamera(choiceId) {
    const choice = CAMERA_CHOICES.find((entry) => entry.id === choiceId);
    if (!choice) return null;
    const controller = getController();
    const engine = controller?.renderEngine ?? null;
    let engineView = null;
    try {
      engineView = typeof engine?.getViewMode === 'function' ? engine.getViewMode() : null;
    } catch { engineView = null; }
    const wasPlanet = selectedViewMode === 'planet' || engineView === 'planet';
    try {
      if (choice.id === 'planet') {
        selectedViewMode = 'planet';
        if (controller && typeof controller.setViewMode === 'function') controller.setViewMode('planet');
      } else {
        selectedViewMode = 'local';
        if (wasPlanet && controller && typeof controller.setViewMode === 'function') {
          controller.setViewMode('local');
        }
        if (controller && typeof controller.setCameraMode === 'function') {
          controller.setCameraMode(choice.mode);
        }
      }
    } catch (error) {
      setStatus(String(error?.message ?? error ?? 'Camera change failed'));
    }
    selectedCameraChoice = choice.id;
    renderCameraStates();
    return { choice: selectedCameraChoice, viewMode: selectedViewMode, mode: choice.mode };
  }

  function renderCameraStates() {
    for (const [id, btn] of cameraButtons) {
      const active = id === selectedCameraChoice;
      btn.classList.toggle('is-active', active);
      btn.dataset.active = active ? '1' : '0';
    }
  }

  function selectQuality(name) {
    if (!QUALITY_CHOICES.includes(name)) return null;
    selectedQuality = name;
    const controller = getController();
    try {
      if (controller && typeof controller.setQuality === 'function') controller.setQuality(name);
    } catch (error) {
      setStatus(String(error?.message ?? error ?? 'Quality change failed'));
    }
    renderQualityStates();
    return selectedQuality;
  }

  function syncQualityFromEngine() {
    if (qualitySynced) return;
    qualitySynced = true;
    const engine = getController()?.renderEngine;
    const preset = engine?.quality?.preset;
    if (QUALITY_CHOICES.includes(preset)) selectedQuality = preset;
  }

  function renderQualityStates() {
    for (const [name, btn] of qualityButtons) {
      const active = name === selectedQuality;
      btn.classList.toggle('is-active', active);
      btn.dataset.active = active ? '1' : '0';
    }
  }

  // ── Quick actuators + inline acks ───────────────────────────────────
  function buildActuatorButtons() {
    actuatorRefs.clear();
    const nodes = [];
    for (const id of ACTUATOR_CHOICES) {
      const wrap = el(host, 'div', { class: 'z6b-act-wrap', dataset: { actuator: id } });
      const btn = el(host, 'button', {
        class: 'z6b-act-btn',
        type: 'button',
        dataset: { actuator: id },
      });
      const label = el(host, 'span', { class: 'z6b-act-label', text: ACTUATOR_LABELS[id] ?? id.toUpperCase() });
      const badge = el(host, 'span', { class: 'z6b-deck-ack hidden', text: '' });
      btn.append(label, badge);
      btn.addEventListener('click', () => triggerActuator(id));
      const reason = el(host, 'div', { class: 'z6b-deck-reason hidden', text: '' });
      reason.dataset.actuator = id;
      wrap.append(btn, reason);
      nodes.push(wrap);
      actuatorRefs.set(id, { wrap, btn, label, badge, reason });
    }
    actuatorRow.replaceChildren(...nodes);
  }

  /** Clamps may only let go of a vehicle whose engines are actually producing thrust. */
  function clampsBlocked(telemetry) {
    const engines = telemetry?.hardware?.engines;
    if (!telemetry?.status?.clampsEngaged || !Array.isArray(engines) || engines.length === 0) return false;
    return !engines.some((engine) => engine?.state === 'running');
  }

  function triggerActuator(id) {
    if (!ACTUATOR_CHOICES.includes(id)) return null;
    const telemetry = lastTelemetry ?? {};
    if (id === 'clamps' && clampsBlocked(telemetry)) {
      setStatus('Ignite engines before releasing clamps');
      return null;
    }
    let cmd = null;
    if (id === 'clamps') cmd = { type: 'clamp.release' };
    else if (id === 'legs') cmd = { type: 'legs.deploy', deploy: true };
    else if (id === 'fins') {
      const fins = telemetry?.hardware?.fins ?? {};
      const controller = getController();
      const deployed = Boolean(fins.deployed || controller?.session?.finsDeployed);
      cmd = { type: 'fin.deploy', deploy: !deployed };
    } else if (id === 'fairing') cmd = { type: 'fairing.split' };
    if (!cmd) return null;
    const at = safeNow();
    const paused = Boolean(telemetry?.time?.paused ?? getController()?.paused);
    let result = null;
    try {
      result = port.send(cmd);
    } catch (error) {
      setStatus(String(error?.message ?? error ?? 'Command rejected'));
      return null;
    }
    if (commands && typeof commands.trackSend === 'function' && result) {
      commands.trackSend(`deck:${id}`, { seq: result.seq, type: result.type, paused }, at);
    }
    renderActuatorAcks(at);
    return result;
  }

  function renderActuatorAcks(nowMs) {
    for (const [id, ref] of actuatorRefs) {
      const status = commands && typeof commands.getStatus === 'function'
        ? commands.getStatus(`deck:${id}`, nowMs)
        : { state: 'ready', reason: null };
      const state = status?.state ?? 'ready';
      const btn = ref.btn;
      btn.classList.toggle('is-queued', state === 'queued');
      btn.classList.toggle('is-sent', state === 'sent');
      btn.classList.toggle('is-accepted', state === 'accepted');
      btn.classList.toggle('is-rejected', state === 'rejected');
      btn.dataset.ackState = state;
      let badgeText = '';
      if (state === 'queued') badgeText = 'QUEUED';
      else if (state === 'sent') badgeText = 'SENT';
      else if (state === 'accepted') badgeText = 'ACCEPTED';
      else if (state === 'rejected') badgeText = 'REJECTED';
      setText(ref.badge, badgeText);
      if (badgeText) ref.badge.classList.remove('hidden');
      else ref.badge.classList.add('hidden');
      if (state === 'rejected' && status?.reason) {
        const reason = String(status.reason);
        setText(ref.reason, reason);
        ref.reason.classList.remove('hidden');
        ref.reason.dataset.reason = reason;
        btn.dataset.ackReason = reason;
      } else {
        setText(ref.reason, '');
        ref.reason.classList.add('hidden');
        ref.reason.dataset.reason = '';
        btn.dataset.ackReason = '';
      }
      if (id === 'clamps') {
        const blocked = clampsBlocked(lastTelemetry);
        ref.btn.disabled = blocked;
        ref.btn.classList.toggle('is-disabled', blocked);
        setText(ref.label, blocked ? 'CLAMPS · NO THRUST' : (ACTUATOR_LABELS.clamps ?? 'CLAMPS'));
      }
    }
  }

  // ── Systems ──────────────────────────────────────────────────────────
  function gn2Capacity(telemetry) {
    const resources = telemetry?.resources ?? {};
    if (isFiniteNumber(resources.gn2CapKg)) return resources.gn2CapKg;
    const controller = getController();
    const bodyId = telemetry?.time?.controlledBodyId ?? controller?.getUiState?.().controlledBodyId ?? null;
    try {
      const hardware = controller?.session?.hardware?.get?.(bodyId) ?? null;
      if (!hardware) return null;
      const prop = typeof hardware.rcsPropellant === 'function'
        ? hardware.rcsPropellant()
        : hardware.rcsPropellant;
      if (isFiniteNumber(prop?.capacityKg)) return prop.capacityKg;
    } catch { /* ignore */ }
    return null;
  }

  function updateResourceRow(ref, current, capacity) {
    const finiteCurrent = isFiniteNumber(current) ? current : null;
    const finiteCapacity = isFiniteNumber(capacity) && capacity > 0 ? capacity : null;
    setText(ref.kg, formatKg(finiteCurrent));
    setText(ref.pct, formatPct(finiteCurrent, finiteCapacity));
    ref.row.dataset.currentKg = finiteCurrent === null ? '' : finiteCurrent.toFixed(1);
    ref.row.dataset.capacityKg = finiteCapacity === null ? '' : finiteCapacity.toFixed(1);
    const width = finiteCurrent !== null && finiteCapacity !== null
      ? `${clampPct((finiteCurrent / finiteCapacity) * 100).toFixed(1)}%`
      : '0%';
    setStyle(ref.fill, 'width', width);
  }

  function updateSystems(telemetry) {
    const resources = telemetry?.resources ?? {};
    updateResourceRow(resourceRows.lox, resources.loxKg, resources.loxCapKg);
    updateResourceRow(resourceRows.rp1, resources.rp1Kg, resources.rp1CapKg);
    updateResourceRow(
      resourceRows.gn2,
      resources.gn2Kg ?? telemetry?.hardware?.rcs?.gn2Kg,
      gn2Capacity(telemetry),
    );

    const allEngines = Array.isArray(telemetry?.hardware?.engines) ? telemetry.hardware.engines : [];
    let primary = resolvePrimaryEngines(telemetry);
    if (!Array.isArray(primary) || primary.length === 0) primary = allEngines;
    const active = primary.filter((engine) => engine?.state === 'starting' || engine?.state === 'running').length;
    const mins = primary.map((engine) => engine?.throttleMin).filter(isFiniteNumber);
    const maxs = primary.map((engine) => engine?.throttleMax).filter(isFiniteNumber);
    const minThr = mins.length > 0 ? Math.min(...mins) : null;
    const maxThr = maxs.length > 0 ? Math.max(...maxs) : null;
    setText(engineCountEl, `${active} / ${primary.length} active`);
    engineCountEl.dataset.active = String(active);
    engineCountEl.dataset.total = String(primary.length);
    if (minThr !== null && maxThr !== null) {
      setText(engineLimitsEl, `THR ${Math.round(minThr * 100)}–${Math.round(maxThr * 100)}%`);
      engineLimitsEl.dataset.min = String(minThr);
      engineLimitsEl.dataset.max = String(maxThr);
    } else {
      setText(engineLimitsEl, 'THR —');
      engineLimitsEl.dataset.min = '';
      engineLimitsEl.dataset.max = '';
    }
  }

  // ── Log feed ─────────────────────────────────────────────────────────
  let lastFeed = null;

  function clearFeed() {
    feedRows.length = 0;
    lastFeed = null;
    seenAckSeqs.clear();
    seenEventKeys.clear();
    logList.replaceChildren();
  }

  function eventTimeS(event) {
    if (isFiniteNumber(event?.timeS)) return event.timeS;
    if (isFiniteNumber(event?.met)) return event.met;
    return null;
  }

  function appendFeedRow(entry) {
    // A burst (one command per engine, held roll pulses) collapses into one counted row.
    if (lastFeed && lastFeed.group === entry.group && feedRows[feedRows.length - 1] === lastFeed.row) {
      lastFeed.count += 1;
      setText(lastFeed.row, `${entry.text} ×${lastFeed.count}`);
      return;
    }
    const row = el(host, 'div', {
      class: `z6b-log-row z6b-log-${entry.kind}`,
      text: entry.text,
      dataset: { kind: entry.kind, tick: String(entry.tick) },
    });
    logList.append(row);
    feedRows.push(row);
    lastFeed = { group: entry.group, row, count: 1 };
    while (feedRows.length > MAX_LOG_ROWS) {
      const oldest = feedRows.shift();
      oldest.remove?.();
    }
  }

  function ingestLogs(snapshot) {
    if (!snapshot) return;
    const additions = [];
    const events = snapshot?.logs?.events;
    if (Array.isArray(events)) {
      for (const event of events) {
        if (!event || typeof event.type !== 'string') continue;
        if (event.severity === 'debug') continue; // RCS duty / engine chatter, not mission events
        const tick = isFiniteNumber(event.tick) ? event.tick : 0;
        const key = `${tick}:${event.type}:${String(event.message ?? '')}:${String(event.data?.partId ?? '')}`;
        if (seenEventKeys.has(key)) continue;
        seenEventKeys.add(key);
        const time = eventTimeS(event);
        const when = time === null ? `t${tick}` : formatMet(time);
        additions.push({
          kind: 'event',
          group: `event:${event.type}:${String(event.message ?? '')}`,
          tick,
          text: `${when} · ${event.type} · ${String(event.message ?? event.type)}`,
        });
      }
    }
    const acks = snapshot?.logs?.commandAcks;
    if (Array.isArray(acks)) {
      for (const ack of acks) {
        if (!ack || typeof ack !== 'object') continue;
        const seq = Number.isSafeInteger(ack.seq) ? ack.seq : null;
        if (seq !== null) {
          if (seenAckSeqs.has(seq)) continue;
          seenAckSeqs.add(seq);
        }
        const tick = isFiniteNumber(ack.tick) ? ack.tick : 0;
        const verdict = ack.accepted ? 'ACCEPTED' : 'REJECTED';
        const reason = ack.reason ? ` · ${String(ack.reason)}` : '';
        const blocked = ack.blockedReason ? ` · ${String(ack.blockedReason)}` : '';
        additions.push({
          kind: 'ack',
          group: `ack:${String(ack.type ?? 'command')}:${verdict}${reason}${blocked}`,
          tick,
          text: `#${seq ?? '—'} · ${String(ack.type ?? 'command')} · ${verdict}${reason}${blocked}`,
        });
      }
    }
    additions.sort((a, b) => a.tick - b.tick);
    for (const entry of additions) appendFeedRow(entry);
  }

  // ── Honest Spec Plate ────────────────────────────────────────────────
  function pickEngineRecord(controller) {
    const controls = controller?.session?.controls;
    if (!controls || typeof controls.entries !== 'function') return null;
    let fallback = null;
    for (const [id, record] of controls.entries()) {
      if (!record?.engine) continue;
      if (record.engine.id === 'merlin-1d') return { id, record };
      if (!fallback) fallback = { id, record };
    }
    return fallback;
  }

  function findVehicleName(controller, vehicleId) {
    if (!controller) {
      const fallback = FALLBACK_VEHICLES.find((entry) => entry.id === vehicleId);
      return fallback ? fallback.label : null;
    }
    const raw = controller?.data?.vehicles?.vehicles;
    if (Array.isArray(raw)) {
      const match = raw.find((entry) => String(entry.id) === String(vehicleId));
      if (match?.name) return String(match.name);
    }
    const built = controller?.scenario?.built?.info;
    if (built?.name) return String(built.name);
    return null;
  }

  function collectMassBreakdown(controller) {
    const assembly = controller?.scenario?.built?.assembly ?? controller?.body?.assembly ?? null;
    const nodes = assembly?.nodes ?? null;
    const byKind = new Map();
    if (nodes && typeof nodes.values === 'function') {
      for (const part of nodes.values()) {
        const kind = String(part?.kind ?? 'other');
        const mass = part?.local?.mass;
        if (!isFiniteNumber(mass)) continue;
        byKind.set(kind, (byKind.get(kind) ?? 0) + mass);
      }
    }
    let total = null;
    try {
      const props = typeof assembly?.massProperties === 'function' ? assembly.massProperties() : null;
      if (isFiniteNumber(props?.mass)) total = props.mass;
    } catch { total = null; }
    if (total === null && byKind.size > 0) {
      total = [...byKind.values()].reduce((sum, value) => sum + value, 0);
    }
    return { byKind, total };
  }

  function computeSpecData() {
    const controller = getController();
    const manifest = controller?.sim?.manifest ?? null;
    const built = controller?.scenario?.built?.info ?? null;
    const vehicleId = controller?.vehicleId ?? manifest?.vehicleId ?? selectedVehicle ?? null;
    const scenarioId = controller?.scenarioId ?? manifest?.scenarioId ?? selectedScenario ?? null;
    const picked = pickEngineRecord(controller);
    const engine = picked?.record?.engine ?? null;
    const sources = engine?.sources ?? {};
    const mass = collectMassBreakdown(controller);
    return { controller, manifest, built, vehicleId, scenarioId, picked, engine, sources, mass };
  }

  function specSignatureOf(data) {
    const { manifest, vehicleId, scenarioId, engine, mass } = data;
    const massPairs = [...mass.byKind.entries()]
      .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
      .map(([kind, value]) => `${kind}:${value.toFixed(3)}`);
    const contract = engine
      ? [
        engine.id, engine.veVacMps, engine.exitAreaM2, engine.maxMassFlowKgS,
        engine.mixtureRatio, engine.throttleMin, engine.throttleMax,
        engine.dryMass?.massKg, engine.dryMass?.twr, engine.dryMass?.reportedMassKg,
        engine.gimbalMaxAngleRad,
        engine.sources?.['performance.veVac']?.kind,
        engine.sources?.['performance.exitArea']?.kind,
        engine.sources?.['performance.maxMassFlow']?.kind,
        engine.sources?.['throttle.min']?.kind,
        engine.sources?.['throttle.max']?.kind,
        engine.sources?.['dryMass.twr']?.kind,
        engine.sources?.['gimbal.maxAngle']?.kind,
      ]
      : [];
    return JSON.stringify({
      vehicleId,
      scenarioId,
      name: findVehicleName(data.controller, vehicleId),
      hash: manifest?.hash ?? null,
      sitesHash: manifest?.sitesHash ?? null,
      vehicleHash: manifest?.vehicleHash ?? null,
      engine: contract,
      massPairs,
      total: mass.total,
    });
  }

  function makeSpecSection(title) {
    const section = el(host, 'div', { class: 'z6b-spec-section' });
    const head = el(host, 'div', { class: 'z6b-spec-section-title', text: title });
    section.append(head);
    return section;
  }

  function addSpecRow(section, label, value, provenance = '', kind = '') {
    const row = el(host, 'div', { class: 'z6b-spec-row' });
    const key = el(host, 'span', { class: 'z6b-spec-key', text: label });
    const val = el(host, 'span', { class: 'z6b-spec-val', text: value });
    const prov = el(host, 'span', { class: 'z6b-spec-prov', text: provenance });
    if (kind) prov.dataset.kind = String(kind);
    row.append(key, val, prov);
    section.append(row);
    return row;
  }

  function renderSpecPlate() {
    const data = computeSpecData();
    const { controller, manifest, engine, sources, mass } = data;
    const sections = [];

    const identity = makeSpecSection('Identity');
    const vehicleName = findVehicleName(controller, data.vehicleId);
    addSpecRow(identity, 'Vehicle', vehicleName ?? NOT_PUBLISHED, vehicleName ? '●' : '', vehicleName ? 'published' : 'missing');
    addSpecRow(
      identity,
      'Scenario',
      data.scenarioId ?? NOT_PUBLISHED,
      data.scenarioId ? '●' : '',
      data.scenarioId ? 'manifest' : 'missing',
    );
    addSpecRow(
      identity,
      'Manifest hash',
      manifest?.hash ?? NOT_PUBLISHED,
      manifest?.hash ? '●' : '',
      manifest?.hash ? 'manifest' : 'missing',
    );
    addSpecRow(
      identity,
      'Sites hash',
      manifest?.sitesHash ?? NOT_PUBLISHED,
      manifest?.sitesHash ? '●' : '',
      manifest?.sitesHash ? 'manifest' : 'missing',
    );
    addSpecRow(
      identity,
      'Vehicle hash',
      manifest?.vehicleHash ?? NOT_PUBLISHED,
      manifest?.vehicleHash ? '●' : '',
      manifest?.vehicleHash ? 'manifest' : 'missing',
    );
    sections.push(identity);

    const engineSection = makeSpecSection('Engine specs');
    const addEngineRow = (label, value, sourceKey, formatter) => {
      if (!isFiniteNumber(value)) {
        addSpecRow(engineSection, label, NOT_PUBLISHED, NOT_PUBLISHED, 'missing');
        return;
      }
      const kind = sources?.[sourceKey]?.kind ?? null;
      addSpecRow(engineSection, label, formatter(value), provenanceSymbol(kind), kind ?? 'unknown');
    };
    addEngineRow('Exhaust velocity (vac)', engine?.veVacMps, 'performance.veVac', (v) => `${v.toFixed(1)} m/s`);
    addEngineRow('Exit area', engine?.exitAreaM2, 'performance.exitArea', (v) => `${v.toFixed(3)} m²`);
    addEngineRow('Max mass flow', engine?.maxMassFlowKgS, 'performance.maxMassFlow', (v) => `${v.toFixed(1)} kg/s`);
    addEngineRow('Mixture ratio', engine?.mixtureRatio, 'performance.mixtureRatio', (v) => `${v.toFixed(2)}`);
    addEngineRow('Throttle min', engine?.throttleMin, 'throttle.min', (v) => `${(v * 100).toFixed(1)}%`);
    addEngineRow('Throttle max', engine?.throttleMax, 'throttle.max', (v) => `${(v * 100).toFixed(1)}%`);
    addEngineRow('Dry mass (resolved)', engine?.dryMass?.massKg, 'dryMass.twr', (v) => `${v.toFixed(1)} kg`);
    addEngineRow('TWR (sea-level)', engine?.dryMass?.twr, 'dryMass.twr', (v) => `${v.toFixed(0)}`);
    addEngineRow(
      'Gimbal max angle',
      engine?.gimbalMaxAngleRad,
      'gimbal.maxAngle',
      (v) => `${((v * 180) / Math.PI).toFixed(1)}°`,
    );
    sections.push(engineSection);

    const massSection = makeSpecSection('Mass breakdown');
    if (mass.byKind.size === 0) {
      addSpecRow(massSection, 'Mass breakdown', NOT_PUBLISHED, NOT_PUBLISHED, 'missing');
    } else {
      const sorted = [...mass.byKind.entries()].sort((a, b) => b[1] - a[1]);
      for (const [kind, value] of sorted) {
        const basis = MASS_BASIS[kind] ?? 'design_assumption: model-derived mass';
        addSpecRow(
          massSection,
          MASS_LABELS[kind] ?? kind,
          `${value.toFixed(1)} kg`,
          provenanceSymbol(basis),
          basis,
        );
      }
      if (isFiniteNumber(mass.total)) {
        addSpecRow(massSection, 'Total mass', `${mass.total.toFixed(1)} kg`, '◐', 'derived');
      } else {
        addSpecRow(massSection, 'Total mass', NOT_PUBLISHED, NOT_PUBLISHED, 'missing');
      }
    }
    sections.push(massSection);

    specContent.replaceChildren(...sections);
    specSignature = specSignatureOf(data);
  }

  function openSpecPlate() {
    specOpen = true;
    element.classList.add('is-spec-open');
    specPlate.classList.remove('hidden');
    setDeckState('full');
    renderSpecPlate();
    return true;
  }

  function closeSpecPlate() {
    specOpen = false;
    element.classList.remove('is-spec-open');
    specPlate.classList.add('hidden');
    return false;
  }

  // ── Update ───────────────────────────────────────────────────────────
  function update(model, telemetry, nowMs) {
    const at = safeNow(nowMs);
    if (model) lastModel = model;
    if (telemetry) lastTelemetry = telemetry;
    const snapshot = telemetry ?? lastTelemetry;

    syncSelectorsFromController();
    syncCameraFromEngine();
    syncQualityFromEngine();

    const epoch = snapshot?.time?.epoch ?? null;
    const reason = snapshot?.time?.epochReason ?? 'init';
    if (epoch !== lastEpoch || reason !== lastEpochReason) {
      if (reason === 'init' || reason === 'restore') clearFeed();
      lastEpoch = epoch;
      lastEpochReason = reason;
    }

    ingestLogs(snapshot);
    updateSystems(snapshot);
    renderActuatorAcks(at);
    renderSelectorStates();
    renderCameraStates();
    renderQualityStates();

    if (specOpen) {
      const nextSignature = specSignatureOf(computeSpecData());
      if (nextSignature !== specSignature) renderSpecPlate();
    }
    return lastModel;
  }

  function dispose() {
    closeSpecPlate();
    clearFeed();
    element.remove?.();
  }

  buildCameraButtons();
  buildActuatorButtons();
  syncSelectorsFromController();
  syncCameraFromEngine();
  syncQualityFromEngine();
  selectTab('vehicle');
  setDeckState('peek');
  renderSelectorStates();
  renderCameraStates();
  renderQualityStates();

  return {
    element,
    setDeckState,
    cycleDeckState,
    selectTab,
    selectCamera,
    selectQuality,
    reloadScenario,
    triggerActuator,
    openSpecPlate,
    closeSpecPlate,
    update,
    dispose,
    getState: () => ({
      deckState,
      tab: activeTab,
      specOpen,
      vehicleId: selectedVehicle,
      scenarioId: selectedScenario,
      camera: selectedCameraChoice,
      viewMode: selectedViewMode,
      quality: selectedQuality,
    }),
  };
}
