// ZADS Vehicle Control workbench. All numbers come from data/ and the src/ engine.
import {
  createFleetStore, LAUNCH_HANDOFF_KEY, buildMissionHandoff, missionVehicleDef, setStackPayload,
  orbitApsides, linkTargetOrbit, describeTargetOrbit, MAX_ECCENTRICITY,
} from '../../src/ui/fleet/mission-store.js';
import { evaluateVehicleStack } from '../../src/ui/fleet/stack-editor.js';
import { expandItems } from '../../src/vehicle/stack-builder.js';
import { listEngineLayouts, getEngineLayout } from '../../src/parts/engine-layouts.js';
import { getEngine, resolveEngine, engineThrust } from '../../src/parts/engines.js';
import { listMaterials } from '../../src/parts/materials.js';
import {
  HARDWARE_DEFAULTS, loadHardwareOverrides, saveHardwareOverrides, resetHardwareOverrides, getHardwareSnapshot,
} from '../../src/config/hardware-specs.js';
import { AIR } from '../../src/config/constants.js';
import { geometryOf, drawProfile, drawEngines, shortName } from './zads-fleet-draw.js';
import { mount3D, offsets, tween } from './zads-fleet-view.js';

const FLEET_KEY = 'f9soa.fleet.v1';
const SCENARIOS = ['pad-ready', 'mid-ascent', 'staging-gate', 'apogee', 'entry-interface', 'orbit', 'landing-approach'];
// Starship has engine layouts and records but no stack in data/vehicles yet.
const STARSHIP = { id: 'starship-ref', name: 'Starship', heightM: 124.4, layouts: [['super-heavy-33', 'Super Heavy', 72.3], ['starship-ship-6', 'Ship', 52.1]], radiusM: 4.5 };
const TABS = [['part', 'Part'], ['family', 'Family'], ['stack', 'Stack'], ['mission', 'Mission'], ['payload', 'Payload']];

const $ = (s) => document.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const clone = (v) => JSON.parse(JSON.stringify(v));
const num = (v, d = 0) => (Number.isFinite(v) ? v.toLocaleString('en-US', { maximumFractionDigits: d, minimumFractionDigits: d }) : '–');
const tonnes = (kg) => (Number.isFinite(kg) ? `${num(kg / 1000, kg < 10000 ? 2 : 1)} t` : '–');
const human = (k) => String(k).replace(/_/g, ' ').replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase().replace(/^./, (c) => c.toUpperCase());
const slug = (s) => String(s).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'item';
const storage = {
  getItem(k) { try { return localStorage.getItem(k); } catch { return null; } },
  setItem(k, v) { try { localStorage.setItem(k, v); } catch { /* quota or private mode */ } },
  removeItem(k) { try { localStorage.removeItem(k); } catch { /* private mode */ } },
};

let store, baseData, templates, sites;
const state = { vehicle: 'f9b5', tab: 'stack', view: 'profile', part: null, payload: null, mission: null, open: new Set() };
let current = null; // { def, flat, data, result, parts }
let gl = null, glToken = 0;
let handlers = [];
let orbitEditor = null; // the mission panel's live target orbit

/* ───────── model ───────── */

function deepExpand(list) {
  return expandItems(clone(list), templates).map((item) => (item.attachments
    ? { ...item, attachments: item.attachments.map((a) => ({ ...a, stack: deepExpand(a.stack) })) }
    : item));
}

function walk(list, fn) {
  for (const item of list) {
    fn(item);
    for (const a of item.attachments ?? []) walk(a.stack, fn);
  }
}

function findItem(flat, partId) {
  const id = String(partId).split('-eng-')[0];
  let hit = null;
  walk(flat, (item) => {
    const pattern = item.id.split('$k').map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('\\d+');
    if (!hit && new RegExp(`^${pattern}$`).test(id)) hit = item;
  });
  return hit;
}

/** Falcon Heavy side boosters are a mirrored pair: an edit to one is applied to both. */
const twins = (id) => (/^s[lr]-/.test(id) ? [`sl-${id.slice(3)}`, `sr-${id.slice(3)}`] : [id]);
const tankGroup = (id) => id.replace(/[a-z0-9]+$/i, '').replace(/^s[lr]-/, 'side-');

function prune(list, drop) {
  for (const item of list) {
    if (!item.attachments) continue;
    item.attachments = item.attachments
      .map((a) => ({ ...a, stack: a.stack.filter((i) => !drop(i)) }))
      .filter((a) => a.stack.length);
    for (const a of item.attachments) prune(a.stack, drop);
  }
}

function setPayload(flat, payloadId) {
  if (payloadId) setStackPayload(flat, store.getPayload(payloadId));
}

/** Evaluate a flat stack against the current structure catalogue without saving it. */
function evaluate(def, flat) {
  const data = store.resolveVehicleData(def.id);
  const vehicles = data.vehicles.vehicles.map((v) => (v.id === def.id ? { ...def, stack: flat } : v));
  const merged = { ...data, vehicles: { ...data.vehicles, vehicles } };
  return { data: merged, result: evaluateVehicleStack(merged, def.id) };
}

function refresh() {
  if (state.vehicle !== STARSHIP.id && !store.listVehicles().has(state.vehicle)) state.vehicle = 'f9b5';
  if (state.payload && !store.listPayloads().has(state.payload)) state.payload = null;
  if (state.vehicle === STARSHIP.id) { current = null; return; }
  const def = store.getVehicle(state.vehicle);
  const flat = deepExpand(def.stack);
  const preview = clone(flat);
  setPayload(preview, state.payload);
  const { data, result } = evaluate(def, preview);
  const parts = result.ok ? geometryOf(result.built, (id) => findItem(preview, id)) : [];
  for (const p of parts) if (p.kind === 'payload') p.model = state.payload ?? 'reference';
  current = { def, flat, preview, data, result, parts };
}

const persist = () => storage.setItem(FLEET_KEY, store.exportFleetJson());
const isShipped = (id) => baseData.vehicles.some((v) => v.id === id);
const isModified = (def) => isShipped(def.id) && JSON.stringify(def) !== JSON.stringify(baseData.vehicles.find((v) => v.id === def.id));

/** Apply an edit to the vehicle; it is saved only if the engine can still build it. */
function editVehicle(mutate) {
  const def = clone(current.def);
  const flat = deepExpand(def.stack);
  mutate(flat, def);
  const next = { ...def, stack: flat };
  const test = clone(flat);
  setPayload(test, state.payload);
  const { result } = evaluate(next, test);
  if (!result.ok) { toast(`Not saved. ${result.errors[0]}`, true); return render(); }
  store.saveVehicle(next);
  persist();
  render();
}

/* ───────── small UI helpers ───────── */

const on = (fn) => { handlers.push(fn); return `data-h="${handlers.length - 1}"`; };
const button = (label, fn, cls = '') => `<button type="button" class="z-btn ${cls}" ${on(fn)}>${esc(label)}</button>`;
const kv = (rows) => `<dl class="z-kv">${rows.filter((r) => r && r[1] !== undefined && r[1] !== null).map(([k, v]) => `<div><dt>${esc(k)}</dt><dd>${esc(v)}</dd></div>`).join('')}</dl>`;
const fold = (key, title, html) => `<details data-fold="${esc(key)}"${state.open.has(key) ? ' open' : ''}><summary>${esc(title)}</summary>${html}</details>`;

function field(label, value, fn, { type = 'number', options, min, max, note } = {}) {
  const id = `f${handlers.length}`;
  const hint = note ?? (Number.isFinite(min) && Number.isFinite(max) && max < 1e8 ? `${min} to ${max}` : '');
  const control = options
    ? `<select id="${id}" ${on((el) => fn(el.value))}>${options.map(([v, t]) => `<option value="${esc(v)}"${String(v) === String(value ?? '') ? ' selected' : ''}>${esc(t)}</option>`).join('')}</select>`
    : `<input id="${id}" type="${type}"${type === 'number' ? ' step="any" inputmode="decimal"' : ''} value="${esc(value)}" ${on((el) => {
      if (type !== 'number') return fn(el.value);
      const v = Number(el.value);
      if (el.value.trim() === '' || !Number.isFinite(v) || (min !== undefined && v < min) || (max !== undefined && v > max)) {
        toast(`${label}: enter a number${hint ? ` from ${hint}` : ''}`, true);
        return render();
      }
      return fn(v);
    })}>`;
  return `<div class="z-field"><label for="${id}">${esc(label)}${hint ? `<small>${esc(hint)}</small>` : ''}</label>${control}</div>`;
}

/** Form for a structure definition's parameter schema. */
function schemaFields(definition, valueOf, set) {
  return Object.entries(definition.params ?? {}).map(([key, spec]) => {
    const label = spec.label ?? human(key);
    if (spec.type === 'ref') {
      if (spec.catalog !== 'material') return '';
      return field(label, valueOf(key, spec), (v) => set(key, v), { options: listMaterials().map((m) => [m.id, m.name]) });
    }
    if (typeof spec.default !== 'number') return '';
    return field(`${label}${spec.unit && spec.unit !== '-' ? ` (${spec.unit})` : ''}`, valueOf(key, spec), (v) => set(key, v), { min: spec.min, max: spec.max });
  }).join('');
}

let toastTimer;
function toast(message, bad = false) {
  const el = $('#toast');
  el.textContent = message;
  el.className = `on${bad ? ' warn' : ''}`;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.className = ''; }, bad ? 6000 : 2600);
}

/* ───────── header: picker, figures, visual ───────── */

const families = () => [
  { name: 'Falcon family', short: 'Falcon', members: [...store.listVehicles().values()] },
  { name: 'Starship family', short: 'Starship', members: [STARSHIP] },
];
const tidy = (name) => name.replace(/\s*\([^)]*\)\s*$/, '');
const choose = (id) => () => { state.vehicle = id; state.part = null; render(); };

function renderPicker() {
  const all = families();
  const mine = all.find((f) => f.members.some((m) => m.id === state.vehicle)) ?? all[0];
  $('#picker').innerHTML = `<div class="fams" role="group" aria-label="Family">${all.map((f) => `<button type="button" aria-pressed="${f === mine}" ${on(choose(f.members[0].id))}>${f.name}</button>`).join('')}</div>
    <div class="members">${mine.members.map((m) => `<button type="button" role="tab" aria-selected="${m.id === state.vehicle}" title="${esc(m.name)}" ${on(choose(m.id))}>${esc(tidy(m.name))}</button>`).join('')}</div>`;
}

function familyTree() {
  return families().map((f) => `<section class="tree"><h3>${f.name} <small>${f.members.length} ${f.members.length === 1 ? 'vehicle' : 'vehicles'}</small></h3>${f.members.map((v) => {
    let facts = `${STARSHIP.heightM} m · Super Heavy + Ship · design target`;
    if (v.id !== STARSHIP.id) {
      const r = evaluateVehicleStack(store.resolveVehicleData(v.id), v.id);
      facts = r.ok ? `${num(r.summary.heightM, 1)} m · ${num(r.summary.massKg / 1000)} t` : 'Does not build';
    }
    return `<button type="button" aria-pressed="${v.id === state.vehicle}" ${on(choose(v.id))}><strong>${esc(tidy(v.name))}</strong><span>${facts}</span></button>`;
  }).join('')}</section>`).join('');
}

function engineBays() {
  if (!current) return STARSHIP.layouts.map(([id, name]) => ({ id, name, layout: getEngineLayout(id), hullRadius: STARSHIP.radiusM, exitM: exitDiameter }));
  return current.parts.filter((p) => p.type !== 'engine').flatMap((p) => {
    const item = findItem(current.preview, p.id);
    return item?.engines ? [{ id: p.id, name: p.name, layout: getEngineLayout(item.engines.layout), hullRadius: p.radius ?? 1.83, exitM: exitDiameter }] : [];
  });
}

function seaLevelThrust(layoutId) {
  try {
    return getEngineLayout(layoutId).slots.reduce((sum, s) => sum
      + engineThrust(resolveEngine(s.engineId, { acceptLegacy: true }), { massFlowFraction: 1, ambientPressurePa: AIR.seaLevelPressure }).thrustN, 0);
  } catch { return null; }
}

function renderFigures() {
  const el = $('#figures');
  if (!current) {
    const thrust = seaLevelThrust('super-heavy-33');
    el.innerHTML = kv([['Height (design target)', `${STARSHIP.heightM} m`], ['Engines', '33 + 6 Raptor'], ['Booster thrust, sea level', thrust ? `${num(thrust / 1000)} kN` : '–'], ['Stack data', 'Not in data/ yet']]);
    return;
  }
  const { result } = current;
  if (!result.ok) { el.innerHTML = `<p class="warn">${esc(result.errors[0])}</p>`; return; }
  const s = result.summary, lift = s.burns.find((b) => b.thrustSlN !== undefined);
  el.innerHTML = kv([
    ['Height', `${num(s.heightM, 1)} m`], ['Liftoff mass', tonnes(lift?.startMassKg ?? s.massKg)],
    ['Thrust, sea level', lift ? `${num(lift.thrustSlN / 1000)} kN` : '–'], ['Thrust / weight', num(s.twrSl, 2)],
    ['Ideal Δv, vacuum', `${num(s.totalDvVacMps)} m/s`], ['Parts', num(s.partCount)],
  ]) + `<p class="soft">Computed by the vehicle model${state.payload ? (current.parts.some((p) => p.kind === 'payload') ? ` with ${esc(store.getPayload(state.payload).name)}` : ' without the selected payload (no payload bay)') : ''}. Δv excludes gravity and drag losses.</p>`
    + (s.twrSl < 1 ? '<p class="warn">Thrust / weight is below 1: this vehicle cannot lift off.</p>' : '');
}

function focusId() {
  if (state.tab !== 'payload') return state.part;
  return state.whole ? null : current?.parts.find((p) => p.kind === 'payload')?.id ?? null;
}
const showPayload = (id) => { state.payload = id; state.whole = false; render(); $('#visual').scrollIntoView({ behavior: calm.matches ? 'auto' : 'smooth', block: 'nearest' }); };

/* Slide the whole drawing card whenever what it shows changes. */
let shownCard = null;
function slideCard() {
  const el = $('#visual');
  const order = [...store.listVehicles().keys(), STARSHIP.id];
  const now = { v: order.indexOf(state.vehicle), w: ['profile', 'engines', '3d'].indexOf(state.view), p: state.payload };
  const was = shownCard;
  shownCard = now;
  if (!was || calm.matches || (was.v === now.v && was.w === now.w && was.p === now.p)) return () => {};
  const dir = Math.sign(now.v - was.v) || Math.sign(now.w - was.w) || 1;
  const rect = el.getBoundingClientRect(), ghost = el.cloneNode(true);
  const canvas = el.querySelector('canvas.gl');
  if (canvas && gl) { gl.draw(); const img = new Image(); img.src = canvas.toDataURL(); img.style.cssText = 'width:100%;height:100%'; ghost.querySelector('canvas.gl').replaceWith(img); }
  ghost.removeAttribute('id');
  ghost.querySelector('.tools')?.remove();
  ghost.style.cssText = `position:absolute;z-index:5;pointer-events:none;overflow:hidden;margin:0;left:${el.offsetLeft}px;top:${el.offsetTop}px;width:${rect.width}px;height:${rect.height}px;background:${getComputedStyle(el).background};border-radius:var(--r)`;
  ghost.querySelector('svg.bp')?.setAttribute('style', 'width:100%;height:calc(100% - 52px)');
  el.parentElement.append(ghost);
  lastBox = null;
  const timing = { duration: 420, easing: EASE };
  ghost.animate([{ transform: 'none', opacity: 1 }, { transform: `translateX(${-dir * 100}%)`, opacity: 0 }], timing).onfinish = () => ghost.remove();
  return () => el.animate([{ transform: `translateX(${dir * 100}%)`, opacity: 0 }, { transform: 'none', opacity: 1 }], timing);
}

function renderVisual() {
  const enter = slideCard();
  queueMicrotask(enter);
  const el = $('#visual');
  const token = ++glToken;
  stopFlat(); // a running 2D tween must not paint over the next view
  gl?.dispose(); gl = null;
  document.querySelectorAll('[data-view]').forEach((b) => {
    b.setAttribute('aria-selected', b.dataset.view === state.view);
    b.disabled = b.dataset.view === '3d' && !current?.result.ok;
  });
  el.dataset.mode = state.view;
  if (state.view === 'engines') return drawEngines(el, engineBays(), state.part);
  if (current && !current.result.ok) { el.innerHTML = '<p class="soft pad">No drawing: this configuration does not build.</p>'; return; }
  if (state.view === '3d' && current) {
    el.innerHTML = '<p class="soft pad">Loading 3D…</p>';
    toolbar(el);
    mount3D(el, current.result.built.assembly, {
      parts: current.parts, selected: focusId(), explode: state.explode,
      onPick: (id) => { state.part = id; state.tab = 'part'; render(); },
    }).then((view) => {
      if (token !== glToken) view.dispose(); else { gl = view; if (!calm.matches) el.querySelector('canvas.gl').animate([{ opacity: 0, transform: 'translateX(40px)' }, { opacity: 1, transform: 'none' }], { duration: 400, easing: EASE }); }
    }).catch((error) => { el.innerHTML = `<p class="warn pad">3D unavailable: ${esc(error.message)}. The profile view works offline.</p>`; });
    return;
  }
  if (!current) {
    const [[, bName, b], [, sName, s]] = STARSHIP.layouts, r = STARSHIP.radiusM;
    const stub = (id, name, z, length, type, extra = {}) => ({ id, name, kind: 'structure', type, x: 0, y: 0, z, length, radius: r, params: extra });
    return drawProfile(el, [stub('super-heavy-33', bName, 0, b, 'cylinder'), stub('starship-ship-6', sName, b, s, 'ogiveCylinder', { cylinderLength: s * 0.65, ogiveLength: s * 0.35 })], { selected: state.part, dryNote: 'Outline from design targets' });
  }
  drawFlat(el);
}

let stopFlat = () => {}, openness = 0, lastBox = null;
function drawFlat(el) {
  stopFlat();
  const from = openness, to = state.explode ? 1 : 0, start = lastBox, gap = offsets(current.parts);
  stopFlat = tween(600, (u) => {
    openness = from + (to - from) * u;
    const parts = current.parts.map((p) => ({ ...p, x: p.x + gap[p.id][0] * openness, z: p.z + gap[p.id][1] * openness, push: gap[p.id][2] * openness }));
    drawProfile(el, parts, { selected: focusId(), cgM: openness ? undefined : current.result.summary.centerOfMass[2], dryNote: openness ? 'Opened up, not to scale' : '' });
    el.classList.toggle('open', openness > 0);
    focusFlat(el, start, u);
    toolbar(el);
  });
}

/** Glide the drawing's viewBox onto the selected part, or back to the whole vehicle. */
function focusFlat(el, start, u) {
  const svg = el.querySelector('svg.bp');
  const full = svg.getAttribute('viewBox').split(' ').map(Number);
  const id = focusId();
  const hit = id && svg.querySelector(`g.pt[data-part="${CSS.escape(id)}"]`);
  let box = full;
  if (hit) {
    const r = hit.getBBox(), ratio = full[2] / full[3];
    const h = Math.min(full[3], Math.max(r.height * 1.5, r.width * 1.5 / ratio, full[3] * 0.14));
    box = [r.x + r.width / 2 - h * ratio / 2, r.y + r.height / 2 - h / 2, h * ratio, h];
  }
  const a = start ?? full;
  lastBox = box.map((v, i) => a[i] + (v - a[i]) * u);
  svg.setAttribute('viewBox', lastBox.join(' '));
  svg.classList.toggle('zoomed', Boolean(hit));
}

function toolbar(el) {
  el.querySelector('.tools')?.remove();
  const bar = document.createElement('div');
  bar.className = 'tools';
  const add = (text, fn) => {
    const b = document.createElement('button');
    b.type = 'button'; b.className = 'z-btn'; b.textContent = text;
    b.onclick = (e) => { e.stopPropagation(); fn(); };
    bar.append(b);
  };
  add(state.explode ? 'Assemble' : 'Open up', () => {
    state.explode = !state.explode;
    if (state.view === '3d') { gl?.setExplode(state.explode); toolbar(el); } else drawFlat(el);
  });
  const part = current.parts.find((p) => p.id === focusId());
  if (part) add('Whole vehicle', () => { state.part = null; state.whole = true; render(); });
  if (part) bar.insertAdjacentHTML('afterbegin', `<strong>${esc(shortName(part.name))}</strong>`);
  el.append(bar);
}

/* ───────── Part level ───────── */

function engineRecord(engineId) {
  const e = getEngine(engineId);
  if (!e) return '';
  const rows = Object.entries(e.performance ?? {}).map(([key, q]) => {
    const value = Number.isFinite(q?.value) ? num(q.value, q.value < 10 ? 3 : 0) : 'not established';
    const source = /^https?:/.test(q?.source ?? '') ? ` · <a href="${esc(q.source)}" target="_blank" rel="noopener"><u>source</u></a>` : '';
    return `<tr><td>${esc(human(key))}<div class="soft">${esc(q?.kind)} · ${esc(q?.confidence)} confidence${source}</div></td><td>${value} ${q?.unit === '-' ? '' : esc(q?.unit)}</td></tr>`;
  }).join('');
  let thrust = [];
  try {
    const r = resolveEngine(engineId, { acceptLegacy: true });
    thrust = [['Thrust, sea level', `${num(engineThrust(r, { massFlowFraction: 1, ambientPressurePa: AIR.seaLevelPressure }).thrustN / 1000)} kN`],
      ['Thrust, vacuum', `${num(engineThrust(r, { massFlowFraction: 1, ambientPressurePa: 0 }).thrustN / 1000)} kN`]];
  } catch { /* record incomplete */ }
  return fold(`engine:${engineId}`, e.name, `${kv([...thrust, ['Propellant', e.propellant], ['Status', e.status]])}<table class="z-table">${rows}</table><p class="soft">${esc(e.description)}</p>`);
}

function partPanel() {
  if (!current) {
    return `<h2>Engine records</h2><p class="soft">Starship has no part stack in data/ yet. These records and layouts are real.</p>${[...new Set(STARSHIP.layouts.flatMap(([id]) => getEngineLayout(id).slots.map((s) => s.engineId)))].map(engineRecord).join('')}`;
  }
  if (!current.result.ok) return `<p class="warn">${esc(current.result.errors[0])}</p>`;
  const list = current.parts.filter((p) => p.type !== 'engine');
  const chosen = current.parts.find((p) => p.id === state.part) ?? list[0];
  const p = chosen.type === 'engine' ? list.find((q) => q.id === chosen.id.split('-eng-')[0]) : chosen;
  const item = findItem(current.flat, p.id) ?? findItem(current.preview, p.id);
  const picker = field('Part', p.id, (v) => { state.part = v; render(); }, { options: [...list].reverse().map((q) => [q.id, `${shortName(q.name)} · ${q.id}`]) });
  const node = current.result.built.assembly.get(p.id);
  const head = `${picker}<h2 style="margin-top:14px">${esc(shortName(p.name))}</h2><p class="soft">${esc(human(p.kind))} · stage ${esc(p.stage)}${item && (item.id.includes('$k') || twins(item.id).length > 1) ? ' · symmetric set, edits apply to all' : ''}</p>`
    + kv([['Mass', tonnes(p.mass)], ['Aft station', `${num(p.z, 2)} m`], ['Length', p.length ? `${num(p.length, 2)} m` : null], ['Diameter', p.radius ? `${num(p.radius * 2, 2)} m` : null]]);
  const edit = (mutate) => editVehicle((flat) => { for (const id of twins(p.id)) { const target = findItem(flat, id); if (target) mutate(target, flat); } });
  let html = head;

  const part = item?.part ?? {};
  if (part.tank) {
    const t = part.tank, holder = node.capabilities.propellantTank;
    const stagewide = (key, v) => editVehicle((flat) => walk(flat, (i) => {
      const x = i.part?.tank;
      if (x && x.propellant === t.propellant && x.totalPropellantKg === t.totalPropellantKg && tankGroup(i.id) === tankGroup(item.id)) x[key] = v;
    }));
    html += kv([['Contents', `${t.component} · ${t.propellant}`], ['In this tank', tonnes((holder.masses.fuelMass ?? 0) + (holder.masses.oxidizerMass ?? 0))], ['Barrel length', `${num(holder.tank.params.barrelLength, 2)} m`]])
      + '<h3>Tank</h3>'
      + field('Stage propellant load (kg)', t.totalPropellantKg, (v) => stagewide('totalPropellantKg', v), { min: 1, note: 'Both tanks. Barrel length is re-solved.' })
      + field('Fill fraction', t.fillFraction, (v) => stagewide('fillFraction', v), { min: 0.5, max: 1 })
      + field('Material', t.material, (v) => edit((i) => { i.part.tank.material = v; }), { options: listMaterials().map((m) => [m.id, m.name]) })
      + field('Maximum operating pressure (Pa)', t.params.meop, (v) => edit((i) => { i.part.tank.params.meop = v; }), { min: 0 });
  }
  if (part.structure) {
    const def = store.listStructures().get(part.structure);
    html += `<h3>Geometry and structure</h3><p class="soft">This vehicle only. Shared defaults are under Family.</p>`
      + schemaFields(def, (k, s) => part.params?.[k] ?? s.default, (k, v) => edit((i) => { i.part.params = { ...i.part.params, [k]: v }; }))
      + fold('sub', 'Subsystem masses', `<table class="z-table">${(def.structure?.subsystems ?? []).map((s) => `<tr><td>${esc(s.name)}<div class="soft">${esc(s.basis)}</div></td><td>${num(part.options?.subsystemOverridesKg?.[s.name] ?? s.massKg)} kg</td></tr>`).join('')}</table>`);
  }
  if (part.body) {
    const b = part.body, isPayload = b.kind === 'payload';
    html += isPayload ? `<p class="soft">Edit payloads under Payload.</p>${button('Open payloads', () => { state.tab = 'payload'; render(); })}`
      : '<h3>Body</h3>' + [['massKg', 'Mass (kg)'], ['radiusM', 'Radius (m)'], ['lengthM', 'Length (m)']].map(([k, l]) => field(l, b[k], (v) => edit((i) => { i.part.body[k] = v; }), { min: 0.001 })).join('');
    if (b.basis) html += `<p class="soft">${esc(b.basis)}</p>`;
  }
  if (item?.engines) {
    const have = Object.keys(current.data.vehicles.engineEnvelopes ?? {});
    const options = listEngineLayouts().filter((l) => l.slots.every((s) => have.includes(s.engineId))).map((l) => [l.id, l.name]);
    html += '<h3>Engines</h3>' + field('Layout', item.engines.layout, (v) => edit((i) => { i.engines.layout = v; }), { options })
      + field('Ignitions per engine', item.engines.ignitionLimit, (v) => edit((i) => { i.engines.ignitionLimit = Math.round(v); }), { min: 0 })
      + [...new Set(getEngineLayout(item.engines.layout).slots.map((s) => s.engineId))].map(engineRecord).join('');
  }
  return html;
}

/* ───────── Family level ───────── */

const structureIds = (def) => { const ids = new Set(); walk(deepExpand(def.stack), (i) => { if (i.part?.structure) ids.add(i.part.structure); }); return ids; };

function familyPanel() {
  if (!current) return `<h2>Families</h2>${familyTree()}`;
  const mine = structureIds(current.def);
  const kin = [...store.listVehicles().values()].filter((v) => [...structureIds(v)].some((id) => mine.has(id)));
  const shared = [...mine].map((id) => {
    const def = store.listStructures().get(id);
    const changed = store.listParts().has(id);
    const set = (k, v) => {
      const before = store.listParts().get(id);
      store.savePart({ ...def, params: { ...def.params, [k]: { ...def.params[k], default: v } } });
      const broken = kin.find((x) => !evaluateVehicleStack(store.resolveVehicleData(x.id), x.id).ok);
      if (broken) { if (before) store.savePart(before); else store.resetPart(id); toast(`Not saved: ${broken.name} would not build.`, true); } else persist();
      render();
    };
    return fold(`def:${id}`, `${shortName(def.name)}${changed ? ' · modified' : ''}`,
      schemaFields(def, (k, s) => s.default, set) + (changed ? `<div class="z-row">${button('Restore shipped part', () => { store.resetPart(id); persist(); render(); })}</div>` : ''));
  }).join('');
  const snap = getHardwareSnapshot();
  const groups = ['GRID_FIN_SPEC', 'LANDING_LEG_SPEC', 'INTERSTAGE_SPEC', 'FAIRING_SPEC', 'ENGINE_VISUAL_SPEC'].map((g) => fold(`hw:${g}`, human(g.replace('_SPEC', '')),
    Object.keys(HARDWARE_DEFAULTS[g]).map((k) => field(human(k), snap[g][k], (v) => {
      saveHardwareOverrides({ [g]: { [k]: v } }, storage); toast('Saved. Applies to every vehicle.'); render();
    })).join(''))).join('');
  return `<h2>Families</h2>${familyTree()}
    <div class="z-row">${button('New variant from this', newVariant, 'solid')}</div>
    <h3>Shared part defaults</h3><p class="soft">A change here reaches every variant that has no override of its own.</p>${shared}
    <h3>Shared hardware</h3><p class="soft">Drives the renderer and actuators across the fleet.</p>${groups}
    <div class="z-row">${button('Reset hardware to shipped', () => { resetHardwareOverrides(storage); render(); })}</div>`;
}

function newVariant() {
  const name = prompt('Name for the new variant', `${current.def.name} variant`)?.trim();
  if (!name) return;
  let id = slug(name), n = 2;
  while (store.listVehicles().has(id)) id = `${slug(name)}-${n++}`;
  store.saveVehicle({ ...clone(current.def), id, name, targets: [] });
  persist();
  state.vehicle = id; state.part = null; render();
}

/* ───────── Stack level ───────── */

function download(name, text) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([text], { type: 'application/json' }));
  a.download = name; a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

function stackPanel() {
  if (!current) return '<p class="soft">A Starship stack needs a definition in data/vehicles before it can be evaluated or flown.</p>';
  const { def, result, parts } = current;
  const solid = parts.filter((p) => p.type !== 'engine');
  const massWithEngines = (p) => p.mass + parts.filter((q) => q.type === 'engine' && q.id.startsWith(`${p.id}-eng-`)).reduce((a, q) => a + q.mass, 0);
  const heaviest = Math.max(...solid.map(massWithEngines), 1);
  const rows = [...solid].sort((a, b) => b.z - a.z).map((p) => `<button type="button" aria-pressed="${p.id === state.part}" ${on(() => { state.part = p.id; state.tab = 'part'; render(); })}>
    <span>${esc(shortName(p.name))}<small class="soft"> · ${esc(p.stage)}</small></span><span class="num">${tonnes(massWithEngines(p))}</span>
    <span class="z-bar"><i style="width:${Math.max(0.5, (massWithEngines(p) / heaviest) * 100)}%"></i></span></button>`).join('');
  const burns = result.ok ? result.summary.burns.map((b) => `<tr><td>${esc(b.id)}<div class="soft">${b.engineCount} engines · Isp ${num(b.ispVacS)} s</div></td><td>${num(b.burnTimeS)}</td><td>${tonnes(b.propellantKg)}</td><td>${num(b.dvVacMps)}</td></tr>`).join('') : '';
  const throttle = (def.burns ?? []).flatMap((b, i) => Object.entries(b.consumeFraction ?? {}).map(([tag, f]) => field(`${b.id}: share of ${tag} propellant used`, f, (v) => editVehicle((flat, d) => { d.burns[i].consumeFraction[tag] = v; }), { min: 0.01, max: 1 }))).join('');
  const targets = (def.targets ?? []).map((t) => {
    const s = result.summary;
    if (!s) return '';
    const lift = s.burns.find((b) => b.thrustSlN !== undefined);
    const actual = { liftoffMassKg: lift?.startMassKg, liftoffThrustSlN: lift?.thrustSlN, heightM: s.heightM, totalDvVacMps: s.totalDvVacMps }[t.quantity];
    const err = (actual - t.expected) / t.expected;
    return `<tr><td>${esc(human(t.id.replace(/-/g, ' ')))}<div class="soft">${esc(t.basis)}</div></td><td class="${Math.abs(err) > t.toleranceRel ? 'warn' : ''}">${err >= 0 ? '+' : ''}${num(err * 100, 1)} %<div class="soft">limit ±${num(t.toleranceRel * 100)} %</div></td></tr>`;
  }).join('');
  return `<h2>${esc(def.name)}</h2><p class="soft">Nose to tail. Tap a part to inspect it.${isModified(def) ? ' Modified from the shipped definition.' : ''}</p>
    <div class="z-list">${rows}</div>
    <h3>Burn plan</h3><div class="z-scroll"><table class="z-table"><tr><th>Burn</th><th>Time s</th><th>Propellant</th><th>Δv m/s</th></tr>${burns}</table></div>${throttle}
    ${targets ? `<h3>Checks against published figures</h3><table class="z-table">${targets}</table>` : ''}
    <div class="z-row">${button('Plan a mission', () => { state.tab = 'mission'; state.mission = null; render(); }, 'solid')}
    ${button('Save as variant', newVariant)}
    ${isModified(def) ? button('Revert to shipped', () => { store.deleteVehicle(def.id); persist(); render(); }) : ''}
    ${!isShipped(def.id) ? button('Delete variant', () => {
    if ([...store.listMissions().values()].some((m) => m.vehicleId === def.id)) return toast('A mission still uses this variant.', true);
    if (!confirm(`Delete ${def.name}?`)) return;
    store.deleteVehicle(def.id); persist(); state.vehicle = 'f9b5'; render();
  }) : ''}</div>
    <div class="z-row">${button('Export fleet JSON', () => download('zads-fleet.json', store.exportFleetJson()))}
    ${button('Import fleet JSON', () => $('#import').click())}</div>`;
}

/* ───────── Mission level ───────── */

/** Write the sim handoff; mission overrides never touch the saved vehicle. */
function fly(mission) {
  try {
    const handoff = buildMissionHandoff(store, mission.id, { baseData });
    localStorage.setItem(LAUNCH_HANDOFF_KEY, JSON.stringify(handoff));
    location.href = 'simulation.html?launch=1';
  } catch (error) { toast(`Cannot fly: ${error.message}`, true); }
}

/* Target orbit: two apsides and an eccentricity, linked while typing and saved on commit. */

const ORBIT_FIELDS = [
  ['altitudeKm', 'Target altitude (km)', 0],
  ['secondApsideKm', 'Second apside (km)', 0],
  ['eccentricity', 'Eccentricity', 0, MAX_ECCENTRICITY],
];
const orbitValues = (orbit) => {
  const a = orbitApsides(orbit);
  return { altitudeKm: a.h1, secondApsideKm: Math.round(a.h2 * 10) / 10, eccentricity: a.e };
};

function orbitFields(orbit) {
  const values = orbitValues(orbit);
  return `${ORBIT_FIELDS.map(([key, label, min, max]) => `<div class="z-field"><label for="orbit-${key}">${label}${max ? `<small>${min} to ${max}</small>` : ''}</label><input id="orbit-${key}" data-orbit="${key}" type="number" step="any" inputmode="decimal" value="${values[key]}"></div>`).join('')}
    <p class="soft" id="orbit-hint" aria-live="polite">${esc(describeTargetOrbit(orbit))}</p>`;
}

/** The typed value as a linked orbit, or null while it is not a usable number yet. */
function typedOrbit(input, orbit) {
  const [key, , min, max] = ORBIT_FIELDS.find((f) => f[0] === input.dataset.orbit);
  const v = Number(input.value);
  if (input.value.trim() === '' || !Number.isFinite(v) || v < min || (max !== undefined && v > max)) return null;
  return linkTargetOrbit(orbit, key, v);
}

function missionPanel() {
  const missions = [...store.listMissions().values()];
  const m = state.mission ? missions.find((x) => x.id === state.mission) : missions.find((x) => x.vehicleId === state.vehicle);
  const create = () => {
    if (!current) return toast('Pick a vehicle with stack data first.', true);
    let n = 1;
    while (store.listMissions().has(`mission-${n}`)) n += 1;
    store.saveMission({ id: `mission-${n}`, name: `${current.def.name} mission ${n}`, vehicleId: current.def.id, payloadId: state.payload, siteId: 'launch-f9-fl', recoverySiteId: 'droneship-atlantic', scenarioId: 'pad-ready', targetOrbit: { altitudeKm: 250, inclinationDeg: 28.5, eccentricity: 0 } });
    state.mission = `mission-${n}`; persist(); render();
  };
  const list = `<div class="z-list">${missions.map((x) => `<button type="button" aria-pressed="${x.id === m?.id}" ${on(() => {
    state.mission = x.id; state.vehicle = x.vehicleId; state.payload = x.payloadId ?? null; state.part = null; render();
  })}><span>${esc(x.name)}</span><span class="soft">${esc(x.scenarioId)}</span></button>`).join('')}</div><div class="z-row">${button('New mission', create)}</div>`;
  if (!m) return `<h2>Missions</h2>${list}`;
  const save = (patch) => {
    store.saveMission({ ...m, ...patch });
    state.mission = m.id;
    if ('vehicleId' in patch) state.vehicle = patch.vehicleId;
    if ('payloadId' in patch) state.payload = patch.payloadId;
    persist(); render();
  };
  const orbit = (k, v) => save({ targetOrbit: linkTargetOrbit(m.targetOrbit, k, v) });
  orbitEditor = { target: m.targetOrbit, save: (next) => save({ targetOrbit: next }) };
  const site = (types) => Object.values(sites).filter((s) => types.includes(s.type)).map((s) => [s.id, s.name]);
  let check = '';
  try {
    const def = missionVehicleDef(store, m);
    const { result } = evaluate(def, def.stack);
    check = result.ok ? kv([['Liftoff mass', tonnes(result.summary.burns.find((b) => b.thrustSlN !== undefined)?.startMassKg)], ['Thrust / weight', num(result.summary.twrSl, 2)], ['Ideal Δv', `${num(result.summary.totalDvVacMps)} m/s`]]) : `<p class="warn">${esc(result.errors[0])}</p>`;
  } catch (error) { check = `<p class="warn">${esc(error.message)}</p>`; }
  return `<h2>Missions</h2>${list}<h3>Setup</h3>
    ${field('Name', m.name, (v) => save({ name: v.trim() || m.name }), { type: 'text' })}
    ${field('Vehicle', m.vehicleId, (v) => save({ vehicleId: v }), { options: [...store.listVehicles().values()].map((v) => [v.id, v.name]) })}
    ${field('Payload', m.payloadId ?? '', (v) => save({ payloadId: v || null }), { options: [['', 'Vehicle reference payload'], ...[...store.listPayloads().values()].map((p) => [p.id, p.name])] })}
    ${field('Recovery hardware', m.hardware ?? '', (v) => save({ hardware: v || undefined }), { options: [['', 'As the vehicle is built'], ['expendable', 'Expendable: no legs or grid fins']] })}
    ${field('Launch site', m.siteId, (v) => save({ siteId: v }), { options: site(['launchPad']) })}
    ${field('Start point', m.scenarioId, (v) => save({ scenarioId: v }), { options: SCENARIOS.map((s) => [s, human(s.replace(/-/g, ' '))]) })}
    <h3>Flight record</h3><p class="soft">Stored with the mission. The current simulation does not yet steer to these.</p>
    ${field('Recovery site', m.recoverySiteId ?? '', (v) => save({ recoverySiteId: v || null }), { options: [['', 'None'], ...site(['landingZone', 'droneship'])] })}
    ${orbitFields(m.targetOrbit)}
    ${field('Inclination (deg)', m.targetOrbit?.inclinationDeg, (v) => orbit('inclinationDeg', v), { min: 0, max: 180 })}
    <h3>With these settings</h3>${check}
    <div class="z-row">${button('Fly this mission', () => fly(m), 'solid')}${button('Delete mission', () => {
    if (!confirm(`Delete ${m.name}?`)) return;
    store.deleteMission(m.id); state.mission = null; persist(); render();
  })}</div>`;
}

/* ───────── Payload builder ───────── */

function payloadPanel() {
  const all = [...store.listPayloads().values()];
  const sel = state.payload ? store.getPayload(state.payload) : null;
  const fairing = current?.parts.find((p) => p.kind === 'fairing' && p.params.cylinderLength);
  const list = `<div class="z-list"><button type="button" aria-pressed="${!sel}" ${on(() => showPayload(null))}><span>Vehicle reference payload</span><span class="soft">as defined</span></button>
    ${all.map((p) => `<button type="button" aria-pressed="${p.id === state.payload}" ${on(() => showPayload(p.id))}><span>${esc(p.name)}</span><span class="num">${tonnes(p.massKg)}</span></button>`).join('')}</div>`;
  const create = () => {
    let n = 1;
    while (store.listPayloads().has(`payload-${n}`)) n += 1;
    const from = sel ?? all[0] ?? { massKg: 1000, radiusM: 1, lengthM: 2 };
    store.savePayload({ id: `payload-${n}`, name: `Payload ${n}`, massKg: from.massKg, radiusM: from.radiusM, lengthM: from.lengthM, description: '' });
    state.payload = `payload-${n}`; persist(); render();
  };
  let editor = '';
  if (sel) {
    const save = (patch) => { store.savePayload({ ...sel, ...patch }); persist(); render(); };
    const volume = Math.PI * sel.radiusM ** 2 * sel.lengthM;
    let fit = '';
    if (fairing) {
      const inner = fairing.radius - (fairing.params.coreThickness ?? 0), tall = fairing.params.cylinderLength + fairing.params.ogiveLength;
      const bad = sel.radiusM >= inner || sel.lengthM > tall;
      fit = `<p class="${bad ? 'warn' : 'soft'}">${bad ? 'Does not fit' : 'Within'} the fairing outline: ${num(inner * 2, 2)} m inside the wall, ${num(tall, 1)} m to the tip. This is not the usable envelope, which is smaller.</p>`;
    }
    editor = `<h3>Edit</h3>
      ${field('Name', sel.name, (v) => save({ name: v.trim() || sel.name }), { type: 'text' })}
      ${field('Mass (kg)', sel.massKg, (v) => save({ massKg: v }), { min: 1 })}
      ${field('Radius (m)', sel.radiusM, (v) => save({ radiusM: v }), { min: 0.05 })}
      ${field('Length (m)', sel.lengthM, (v) => save({ lengthM: v }), { min: 0.05 })}
      ${field('Description', sel.description ?? '', (v) => save({ description: v }), { type: 'text' })}
      ${kv([['Envelope volume', `${num(volume, 1)} m³`], ['Bulk density', `${num(sel.massKg / volume)} kg/m³`]])}${fit}
      <div class="z-row">${button('Delete payload', () => {
    if ([...store.listMissions().values()].some((m) => m.payloadId === sel.id)) return toast('A mission still carries this payload.', true);
    if (!confirm(`Delete ${sel.name}?`)) return;
    store.deletePayload(sel.id); state.payload = null; persist(); render();
  })}</div>`;
  }
  return `<h2>Payload</h2><p class="soft">The selected payload is fitted to the drawing and figures.</p>${list}<div class="z-row">${button('New payload', create, 'solid')}</div>${editor}`;
}

/* ───────── render + events ───────── */

const PANELS = { part: partPanel, family: familyPanel, stack: stackPanel, mission: missionPanel, payload: payloadPanel };

const calm = matchMedia('(prefers-reduced-motion: reduce)');
const inkAt = new Map();
const EASE = 'cubic-bezier(.2,.8,.2,1)';
/** Underline that glides from its previous position, surviving innerHTML rebuilds. */
function slideInk(box) {
  const on = box.querySelector('[aria-selected=true]');
  box.querySelector('.z-ink')?.remove();
  if (!on) return;
  const ink = document.createElement('i');
  ink.className = 'z-ink';
  const to = { width: `${on.offsetWidth}px`, transform: `translateX(${on.offsetLeft}px)` };
  Object.assign(ink.style, to);
  box.append(ink);
  const from = inkAt.get(box.id);
  if (from && !calm.matches) ink.animate([from, to], { duration: 320, easing: EASE });
  inkAt.set(box.id, to);
}
let shown = null;
function animateChange() {
  const tab = TABS.findIndex(([id]) => id === state.tab);
  const was = shown;
  shown = { tab, vehicle: state.vehicle };
  if (!was || calm.matches || (was.tab === tab && was.vehicle === state.vehicle)) return;
  const x = was.tab === tab ? 0 : Math.sign(tab - was.tab) * 28;
  $('#panel').animate([{ opacity: 0, transform: `translate(${x}px,${x ? 0 : 8}px)` }, { opacity: 1, transform: 'none' }], { duration: 300, easing: EASE });
}

function render() {
  handlers = [];
  document.body.dataset.tab = state.tab;
  refresh();
  renderPicker();
  renderFigures();
  renderVisual();
  $('#tabs').innerHTML = TABS.map(([id, name]) => `<button type="button" role="tab" aria-selected="${id === state.tab}" ${on(() => { state.tab = id; render(); })}>${name}</button>`).join('');
  try { $('#panel').innerHTML = PANELS[state.tab](); } catch (error) { console.error(error); $('#panel').innerHTML = `<p class="warn">${esc(error.message)}</p>`; }
  ['#picker', '#views', '#tabs'].forEach((s) => slideInk($(s)));
  animateChange();
}

/** Slides run inside a clipping stage, so nothing can widen the page (phones zoom out when it grows). */
function stage(el) {
  if (el.parentElement.classList.contains('stage')) return;
  const box = document.createElement('div');
  box.className = 'stage';
  el.before(box);
  box.append(el);
}

export async function boot() {
  ['#visual', '#panel'].forEach((s) => stage($(s)));
  const json = async (u) => { const r = await fetch(u); if (!r.ok) throw new Error(`${u}: HTTP ${r.status}`); return r.json(); };
  loadHardwareOverrides(storage);
  const [vehicles, structures, siteFile] = await Promise.all([json('../data/vehicles/f9-vehicles.json'), json('../data/parts/f9b5-structures.json'), json('../data/sites.json')]);
  sites = siteFile.sites;
  templates = vehicles.templates ?? {};
  baseData = { vehicles: vehicles.vehicles, structures: [...(structures.parts ?? []), ...(vehicles.structureDefinitions ?? [])], templates, engineEnvelopes: vehicles.engineEnvelopes };
  store = createFleetStore({ baseData, storage });
  const saved = storage.getItem(FLEET_KEY);
  if (saved) try { store.importFleetJson(saved); } catch { toast('Saved fleet could not be read; showing shipped data.', true); }

  document.addEventListener('click', (e) => {
    const part = e.target.closest('#visual [data-part]');
    if (part) { state.part = part.dataset.part; if (current) state.tab = 'part'; return render(); }
    const view = e.target.closest('[data-view]');
    if (view) { state.view = view.dataset.view; renderVisual(); slideInk($('#views')); return; }
    const el = e.target.closest('[data-h]');
    if (el && !/^(INPUT|SELECT)$/.test(el.tagName)) handlers[el.dataset.h]?.(el);
  });
  document.addEventListener('input', (e) => {
    if (!e.target.dataset?.orbit || !orbitEditor) return;
    const next = typedOrbit(e.target, orbitEditor.target);
    if (!next) return;
    const values = orbitValues(next);
    for (const input of document.querySelectorAll('[data-orbit]')) {
      if (input !== e.target) input.value = String(values[input.dataset.orbit]);
    }
    $('#orbit-hint').textContent = describeTargetOrbit(next);
  });
  document.addEventListener('change', (e) => {
    if (e.target.dataset?.orbit && orbitEditor) {
      const next = typedOrbit(e.target, orbitEditor.target);
      if (next) return orbitEditor.save(next);
      toast(`${e.target.labels[0].firstChild.textContent}: enter a valid number`, true);
      return render();
    }
    if (e.target.id === 'import') {
      const [file] = e.target.files;
      file?.text().then((text) => {
        const before = store.exportFleetJson();
        try { store.importFleetJson(text); state.vehicle = 'f9b5'; state.payload = state.mission = state.part = null; persist(); render(); toast('Fleet imported.'); }
        catch (error) { store.importFleetJson(before); toast(`Import failed: ${error.message}`, true); }
      });
      e.target.value = '';
      return;
    }
    const el = e.target.closest('[data-h]');
    if (el) handlers[el.dataset.h]?.(el);
  });
  document.addEventListener('toggle', (e) => { const k = e.target.dataset?.fold; if (k) state.open[e.target.open ? 'add' : 'delete'](k); }, true);
  let width = innerWidth;
  addEventListener('resize', () => { if (innerWidth === width) return; width = innerWidth; if (state.view === '3d') gl?.draw(); else renderVisual(); });
  render();
  document.fonts?.ready.then(() => ['#picker', '#views', '#tabs'].forEach((s) => slideInk($(s))));
}
