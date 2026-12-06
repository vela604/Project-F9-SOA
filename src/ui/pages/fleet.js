// Fleet page (S20, Plan §9.1): family parts editor, stack builder, payloads and missions.
//
// The page is a thin renderer over the fleet models: schemas generate the part forms, the stack
// document produces the same vehicle data the shipped vehicles use, and missions are plain JSON that
// sim-full reads through "Fly this". Data is exported/imported as one document; localStorage is only
// a cache.

import { createSitesRegistry } from '../../world/sites.js';
import { createFleetStore } from '../fleet/fleet-store.js';
import { createPartsEditor } from '../fleet/parts-editor.js';
import { createStackDocument, ENGINE_LAYOUT_CHOICES } from '../fleet/stack-document.js';
import { el, num, select, textInput } from '../dom.js';
import { themeCss } from '../theme.js';

const DATA = Object.freeze({
  vehicles: '/data/vehicles/f9-vehicles.json',
  structures: '/data/parts/f9b5-structures.json',
  sites: '/data/sites.json',
});

const SLIDES = Object.freeze([
  Object.freeze({ id: 'parts', title: 'Parts' }),
  Object.freeze({ id: 'stack', title: 'Stack builder' }),
  Object.freeze({ id: 'payloads', title: 'Payloads' }),
  Object.freeze({ id: 'missions', title: 'Missions' }),
  Object.freeze({ id: 'data', title: 'Data' }),
]);

let store;
let vehiclesJson;
let structures;
let sites;

const state = {
  slide: 'parts',
  partId: null,
  stackId: null,
  doc: null,
  status: '',
};

function fail(error) {
  const box = document.getElementById('error');
  box.style.display = 'grid';
  box.querySelector('pre').textContent = `fleet: ${error?.stack ?? error}`;
  console.error(error);
}

async function loadJson(url) {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`);
  return response.json();
}

let toastTimer = 0;
function toast(message) {
  const box = document.getElementById('toast');
  box.textContent = message;
  box.classList.add('show');
  window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => box.classList.remove('show'), 4000);
}

function saveStore() {
  try {
    store.save();
  } catch (error) {
    toast(`Could not save to this browser: ${error.message}`);
  }
}

const section = (title, children) => el('section', {}, [el('h2', { text: title }), ...[].concat(children).filter(Boolean)]);
const field = (label, input, note = '') => el('div', { class: 'row' }, [
  el('span', { class: 'row-label', text: label }),
  input,
  note ? el('span', { class: 'note', text: note }) : null,
]);
const button = (label, onclick, props = {}) => el('button', { type: 'button', text: label, onclick, ...props });

function baseVehicleData() {
  return {
    vehicles: vehiclesJson.vehicles,
    engineEnvelopes: vehiclesJson.engineEnvelopes,
    structureDefinitions: structures.parts,
  };
}

// ---------------------------------------------------------------- parts

function partsSlide() {
  const definitions = structures.parts;
  if (!state.partId) state.partId = definitions[0].id;
  const editor = createPartsEditor({ definitions });
  const override = store.partOverrides()[state.partId];
  try {
    if (override) editor.applyJSON({ partId: state.partId, values: override });
    else editor.select(state.partId);
  } catch (error) {
    toast(error.message);
    editor.select(state.partId);
  }
  const status = el('div', { class: 'note', text: 'Values are SI; ranges come from the schema.' });

  const set = (key, value) => {
    try {
      editor.set(key, value);
      status.textContent = 'Changed (not saved yet).';
      status.className = 'note';
    } catch (error) {
      status.textContent = error.message;
      status.className = 'bad';
    }
  };

  const fields = editor.fields().map((descriptor) => {
    let input;
    const value = editor.values()[descriptor.key];
    if (descriptor.type === 'enum') {
      input = select({ options: descriptor.values, value, onChange: (next) => set(descriptor.key, next) });
    } else if (descriptor.type === 'boolean') {
      input = el('input', { type: 'checkbox' });
      input.checked = value === true;
      input.onchange = () => set(descriptor.key, input.checked);
    } else if (descriptor.type === 'ref') {
      input = textInput({ value: String(value ?? ''), onInput: (next) => set(descriptor.key, next) });
    } else {
      input = el('input', {
        type: 'number', step: 'any', value: String(value ?? ''),
        ...(descriptor.min === null ? {} : { min: String(descriptor.min) }),
        ...(descriptor.max === null ? {} : { max: String(descriptor.max) }),
      });
      input.onchange = () => set(descriptor.key, Number(input.value));
    }
    const range = descriptor.type === 'number' || descriptor.type === 'integer'
      ? `[${descriptor.unit || '-'}] ${num(descriptor.min, 3)} … ${num(descriptor.max, 3)}${descriptor.display ? ` (display ${descriptor.display})` : ''}`
      : (descriptor.unit ? `[${descriptor.unit}]` : '');
    return field(descriptor.label, input, range);
  });

  return section('Family parts editor', [
    field('Part', select({
      options: definitions.map((definition) => ({ value: definition.id, label: `${definition.name} (${definition.kind})` })),
      value: state.partId,
      onChange: (id) => {
        state.partId = id;
        render();
      },
    })),
    ...fields,
    el('div', { class: 'toolbar' }, [
      button('Validate', () => {
        const result = editor.validate();
        status.className = result.ok ? 'good' : 'bad';
        status.textContent = result.ok
          ? 'Valid: the part factory accepts these values.'
          : result.errors.map((error) => error.message).join(' · ');
      }),
      button('Save override', () => {
        const result = editor.validate();
        if (!result.ok) {
          status.className = 'bad';
          status.textContent = result.errors.map((error) => error.message).join(' · ');
          return;
        }
        store.setPartOverride(state.partId, result.values);
        saveStore();
        status.className = 'good';
        status.textContent = 'Override saved to the fleet document.';
        toast(`Saved override for ${state.partId}`);
      }),
      button('Reset to shipped', () => {
        store.clearPartOverride(state.partId);
        saveStore();
        render();
        toast('Override cleared');
      }),
    ]),
    status,
    el('div', { class: 'note', text: 'Overrides are stored in the fleet document, not written back to the shipped data files.' }),
  ]);
}

// ---------------------------------------------------------------- stack

function uniqueBlockId(doc) {
  const used = new Set();
  for (const item of doc.items()) {
    used.add(item.id);
    for (const radial of item.radials) used.add(radial.id);
  }
  for (let index = 1; ; index += 1) {
    const id = `block-${index}`;
    if (!used.has(id)) return id;
  }
}

function ensureStackDocument() {
  if (state.doc) return state.doc;
  const saved = state.stackId ? store.getStack(state.stackId) : null;
  if (saved?.document) {
    state.doc = createStackDocument({ id: saved.id, name: saved.name });
    try {
      state.doc.load(saved.document);
    } catch (error) {
      toast(`Saved stack could not be read: ${error.message}`);
      state.doc = createStackDocument({ id: saved.id });
    }
  } else {
    state.doc = createStackDocument({ id: `stack-${Date.now().toString(36)}`, name: 'New stack' });
  }
  return state.doc;
}

function stackSlide() {
  const doc = ensureStackDocument();
  const stacks = store.stacks();
  const preview = el('div', { class: 'note' });
  const status = el('div', { class: 'note' });

  const refreshPreview = () => {
    const result = doc.preview(baseVehicleData());
    if (result.ok) {
      preview.className = 'good';
      preview.textContent = `Builds: ${num(result.massKg / 1000, 1)} t · ${num(result.heightM, 1)} m · ${result.blockCount} blocks · ${result.radialCount} radial boosters · ${result.parts} parts. Block mass ${num(result.blockMassKg / 1000, 1)} t; the rest is engine dry mass.`;
    } else {
      preview.className = 'bad';
      preview.textContent = `Does not build: ${result.errors.join(' · ')}`;
    }
  };

  const enginesFor = (item) => select({
    options: ENGINE_LAYOUT_CHOICES,
    value: item.engines?.layout ?? '',
    onChange: (value) => {
      try {
        doc.setEngines(item.id, value ? { layout: value, datumZ: item.engines?.datumZ ?? 0 } : null);
        refreshPreview();
      } catch (error) {
        status.textContent = error.message;
      }
    },
  });

  const blocks = doc.items().map((item, index, all) => {
    const mass = el('input', { type: 'number', step: 'any', value: String(Number((item.massKg / 1000).toFixed(3))) });
    mass.onchange = () => {
      try {
        doc.updateItem(item.id, { massKg: Number(mass.value) * 1000 });
        refreshPreview();
      } catch (error) {
        status.textContent = error.message;
      }
    };
    const length = el('input', { type: 'number', step: 'any', value: String(item.lengthM) });
    length.onchange = () => {
      try {
        doc.updateItem(item.id, { lengthM: Number(length.value) });
        refreshPreview();
      } catch (error) {
        status.textContent = error.message;
      }
    };
    const radius = el('input', { type: 'number', step: 'any', value: String(item.radiusM) });
    radius.onchange = () => {
      try {
        doc.updateItem(item.id, { radiusM: Number(radius.value) });
        refreshPreview();
      } catch (error) {
        status.textContent = error.message;
      }
    };
    const stage = textInput({
      value: item.stage,
      onInput: (value) => {
        try {
          doc.updateItem(item.id, { stage: value });
        } catch (error) {
          status.textContent = error.message;
        }
      },
    });
    const name = textInput({
      value: item.name,
      onInput: (value) => {
        try {
          doc.updateItem(item.id, { name: value || item.id });
        } catch (error) {
          status.textContent = error.message;
        }
      },
    });

    const radialRows = item.radials.map((radial) => {
      const azimuth = el('input', { type: 'number', step: 'any', value: String(radial.azimuthDeg) });
      azimuth.onchange = () => {
        try {
          doc.updateRadial(item.id, radial.id, { azimuthDeg: Number(azimuth.value) });
          refreshPreview();
        } catch (error) {
          status.textContent = error.message;
        }
      };
      const radialMass = el('input', { type: 'number', step: 'any', value: String(Number((radial.stack[0].massKg / 1000).toFixed(3))) });
      radialMass.onchange = () => {
        try {
          doc.updateRadial(item.id, radial.id, { massKg: Number(radialMass.value) * 1000 });
          refreshPreview();
        } catch (error) {
          status.textContent = error.message;
        }
      };
      const radialLength = el('input', { type: 'number', step: 'any', value: String(radial.stack[0].lengthM) });
      radialLength.onchange = () => {
        try {
          doc.updateRadial(item.id, radial.id, { lengthM: Number(radialLength.value) });
          refreshPreview();
        } catch (error) {
          status.textContent = error.message;
        }
      };
      const radialRadius = el('input', { type: 'number', step: 'any', value: String(radial.radiusM) });
      radialRadius.onchange = () => {
        try {
          doc.updateRadial(item.id, radial.id, { radiusM: Number(radialRadius.value) });
          refreshPreview();
        } catch (error) {
          status.textContent = error.message;
        }
      };
      return el('div', { class: 'radial' }, [
        el('div', { class: 'block-head' }, [
          el('span', { text: `Radial booster · ${radial.id}` }),
          button('remove', () => {
            doc.removeRadial(item.id, radial.id);
            render();
          }),
        ]),
        field('Azimuth [deg]', azimuth),
        field('Mass [t]', radialMass),
        field('Length [m]', radialLength),
        field('Radius [m]', radialRadius),
        el('div', { class: 'note', text: 'The radial booster is attached at half the parent block height and flies as its own subtree after separation (S13).' }),
      ]);
    });

    const payloads = store.payloads();
    return el('div', { class: 'block' }, [
      el('div', { class: 'block-head' }, [
        el('span', { text: `Block ${index + 1} of ${all.length} · ${item.id}` }),
        el('span', { class: 'toolbar' }, [
          button('↑', () => { doc.move(item.id, -1); render(); }, { disabled: index === 0 }),
          button('↓', () => { doc.move(item.id, 1); render(); }, { disabled: index === all.length - 1 }),
          button('radial', () => { doc.addRadial(item.id); render(); }),
          button('remove', () => { doc.removeItem(item.id); render(); }, { disabled: all.length <= 1 }),
        ]),
      ]),
      field('Name', name),
      field('Stage', stage),
      field('Mass [t]', mass),
      field('Length [m]', length),
      field('Radius [m]', radius),
      field('Engines', enginesFor(item)),
      ...radialRows,
      payloads.length === 0 ? null : el('div', { class: 'row' }, [
        el('span', { class: 'row-label', text: 'Add payload block' }),
        select({
          options: payloads.map((payload) => ({ value: payload.id, label: `${payload.name} · ${num(payload.massKg / 1000, 1)} t` })),
          value: payloads[0].id,
          onChange: (id) => {
            const payload = payloads.find((entry) => entry.id === id);
            doc.addItem({
              id: `payload-${Date.now().toString(36)}`,
              name: payload.name,
              massKg: payload.massKg,
              radiusM: payload.radiusM,
              lengthM: payload.lengthM,
              stage: 'payload',
            });
            render();
          },
        }),
      ]),
    ]);
  });

  refreshPreview();

  return section('Stack builder', [
    field('Saved stack', select({
      options: [{ value: '', label: 'new stack' }, ...stacks.map((entry) => ({ value: entry.id, label: entry.name }))],
      value: state.stackId ?? '',
      onChange: (id) => {
        state.stackId = id || null;
        state.doc = null;
        render();
      },
    })),
    field('Stack name', textInput({
      value: doc.name,
      onInput: (value) => {
        try {
          doc.setName(value || doc.id);
        } catch (error) {
          status.textContent = error.message;
        }
      },
    })),
    el('div', { class: 'note', text: `Vehicle id: ${doc.id}` }),
    ...blocks,
    el('div', { class: 'toolbar' }, [
      button('Add block', () => {
        doc.addItem({
          id: uniqueBlockId(doc),
          name: `Block ${doc.items().length + 1}`,
          stage: 's2',
          massKg: 5000,
          radiusM: 1.83,
          lengthM: 4,
        });
        render();
      }),
      button('Save stack', () => {
        const result = doc.preview(baseVehicleData());
        if (!result.ok) {
          status.className = 'bad';
          status.textContent = `Fix the build errors before saving: ${result.errors.join(' · ')}`;
          return;
        }
        const entry = { id: doc.id, name: doc.name, document: doc.toJSON(), vehicle: doc.toVehicleData(baseVehicleData()) };
        if (store.getStack(doc.id)) store.updateStack(entry);
        else store.addStack(entry);
        saveStore();
        state.stackId = doc.id;
        status.className = 'good';
        status.textContent = 'Stack saved. It is now available to missions.';
        toast(`Stack saved: ${doc.name}`);
        render();
      }),
      button('Preview only', refreshPreview),
    ]),
    preview,
    status,
    el('div', { class: 'note', text: 'Custom blocks use a user-entered mass (not a wall-thickness build), and the preview height is the sum of block lengths. Engine layouts, envelopes and dry masses come from the shipped data.' }),
  ]);
}

// ---------------------------------------------------------------- payloads

function payloadsSlide() {
  const form = {
    id: `payload-${Date.now().toString(36)}`,
    name: 'Payload',
    massKg: 5000,
    radiusM: 1.5,
    lengthM: 3,
  };
  const status = el('div', { class: 'note' });
  const payloads = store.payloads();

  const add = () => {
    try {
      store.addPayload({ ...form });
      saveStore();
      toast(`Payload added: ${form.name}`);
      render();
    } catch (error) {
      status.className = 'bad';
      status.textContent = error.message;
    }
  };

  return section('Payloads', [
    field('Id', textInput({ value: form.id, onInput: (value) => { form.id = value; } })),
    field('Name', textInput({ value: form.name, onInput: (value) => { form.name = value; } })),
    field('Mass [t]', el('input', { type: 'number', step: 'any', value: String(form.massKg / 1000), onchange: (event) => { form.massKg = Number(event.target.value) * 1000; } })),
    field('Radius [m]', el('input', { type: 'number', step: 'any', value: String(form.radiusM), onchange: (event) => { form.radiusM = Number(event.target.value); } })),
    field('Length [m]', el('input', { type: 'number', step: 'any', value: String(form.lengthM), onchange: (event) => { form.lengthM = Number(event.target.value); } })),
    el('div', { class: 'toolbar' }, [button('Add payload', add)]),
    status,
    payloads.length === 0
      ? el('div', { class: 'note', text: 'No payloads yet.' })
      : el('div', {}, payloads.map((payload) => el('div', { class: 'list-row' }, [
        el('span', { text: `${payload.name} · ${payload.id}` }),
        el('span', { class: 'note', text: `${num(payload.massKg / 1000, 2)} t · r ${payload.radiusM} m · L ${payload.lengthM} m` }),
        button('remove', () => {
          store.removePayload(payload.id);
          saveStore();
          render();
        }),
      ]))),
    el('div', { class: 'note', text: 'Shipped vehicles carry their own reference payload; a payload is inserted as a block when you add it in the stack builder.' }),
  ]);
}

// ---------------------------------------------------------------- missions

function missionsSlide() {
  const stacks = store.stacks();
  const payloads = store.payloads();
  const builtin = vehiclesJson.vehicles.map((vehicle) => vehicle.id);
  const form = {
    id: `mission-${Date.now().toString(36)}`,
    name: 'Mission',
    vehicleId: builtin[0],
    stackId: null,
    payloadId: payloads[0]?.id ?? null,
    siteId: sites.sites[0].id,
    targetAltitudeKm: 200,
  };
  const status = el('div', { class: 'note' });
  const missions = store.missions();

  const vehicleOptions = [
    ...builtin.map((id) => ({ value: id, label: `shipped · ${id}` })),
    ...stacks.map((stack) => ({ value: stack.id, label: `custom · ${stack.name}` })),
  ];

  return section('Missions', [
    field('Id', textInput({ value: form.id, onInput: (value) => { form.id = value; } })),
    field('Name', textInput({ value: form.name, onInput: (value) => { form.name = value; } })),
    field('Vehicle', select({
      options: vehicleOptions,
      value: form.vehicleId,
      onChange: (value) => {
        form.vehicleId = value;
        form.stackId = stacks.some((stack) => stack.id === value) ? value : null;
      },
    })),
    field('Payload', select({
      options: [{ value: '', label: 'none' }, ...payloads.map((payload) => ({ value: payload.id, label: payload.name }))],
      value: form.payloadId ?? '',
      onChange: (value) => { form.payloadId = value || null; },
    })),
    field('Site', select({
      options: sites.sites.map((site) => ({ value: site.id, label: `${site.name} (${site.type})` })),
      value: form.siteId,
      onChange: (value) => { form.siteId = value; },
    })),
    field('Target altitude [km]', el('input', {
      type: 'number', step: 'any', value: String(form.targetAltitudeKm),
      onchange: (event) => { form.targetAltitudeKm = Number(event.target.value); },
    })),
    el('div', { class: 'toolbar' }, [
      button('Save mission', () => {
        try {
          store.addMission({
            id: form.id,
            name: form.name,
            vehicleId: form.vehicleId,
            siteId: form.siteId,
            stackId: form.stackId,
            payloadId: form.payloadId,
            targetAltitudeM: form.targetAltitudeKm * 1000,
          });
          saveStore();
          toast(`Mission saved: ${form.name}`);
          render();
        } catch (error) {
          status.className = 'bad';
          status.textContent = error.message;
        }
      }),
    ]),
    status,
    missions.length === 0
      ? el('div', { class: 'note', text: 'No missions yet.' })
      : el('div', {}, missions.map((mission) => el('div', { class: 'list-row' }, [
        el('span', {}, [
          el('b', { text: mission.name }),
          el('span', { class: 'note', text: ` · ${mission.vehicleId} · ${mission.siteId} · target ${num((mission.targetAltitudeM ?? 0) / 1000, 0)} km` }),
        ]),
        el('span', { class: 'toolbar' }, [
          el('a', { href: store.missionFlyUrl(mission.id), target: '_blank', rel: 'noopener', text: 'Fly this' }),
          button('remove', () => {
            store.removeMission(mission.id);
            saveStore();
            render();
          }),
        ]),
      ]))),
    el('div', { class: 'note', text: '“Fly this” opens sim-full with the mission. A custom stack’s vehicle data travels inside the same fleet document.' }),
  ]);
}

// ---------------------------------------------------------------- data

function dataSlide() {
  const status = el('div', { class: 'note' });
  const text = el('textarea', { rows: '16' });
  text.value = store.exportJSON();
  const importBox = el('textarea', { rows: '8', placeholder: 'paste a fleet document' });
  return section('Fleet data', [
    el('div', { class: 'note', text: 'The fleet document is plain JSON: parts overrides, stacks (with their vehicle data), payloads and missions. localStorage is only a cache.' }),
    text,
    el('div', { class: 'toolbar' }, [
      button('Refresh export', () => { text.value = store.exportJSON(); }),
      button('Import', () => {
        try {
          store.importJSON(importBox.value);
          saveStore();
          state.doc = null;
          status.className = 'good';
          status.textContent = 'Imported.';
          render();
        } catch (error) {
          status.className = 'bad';
          status.textContent = error.message;
        }
      }),
    ]),
    importBox,
    status,
  ]);
}

// ---------------------------------------------------------------- shell

function renderNav() {
  const nav = document.getElementById('nav');
  nav.replaceChildren(...SLIDES.map((slide) => el('button', {
    type: 'button',
    text: slide.title,
    'aria-pressed': String(slide.id === state.slide),
    onclick: () => {
      state.slide = slide.id;
      render();
    },
  })));
}

function render() {
  renderNav();
  const slide = document.getElementById('slide');
  const views = { parts: partsSlide, stack: stackSlide, payloads: payloadsSlide, missions: missionsSlide, data: dataSlide };
  try {
    slide.replaceChildren(views[state.slide]());
  } catch (error) {
    fail(error);
  }
}

async function main() {
  document.head.append(el('style', { text: themeCss(':root') }));
  const [vehicles, structureData, sitesJson] = await Promise.all([
    loadJson(DATA.vehicles),
    loadJson(DATA.structures),
    loadJson(DATA.sites),
  ]);
  vehiclesJson = vehicles;
  structures = structureData;
  sites = createSitesRegistry(sitesJson);
  store = createFleetStore({ storage: window.localStorage });
  try {
    store.loadFromStorage();
  } catch (error) {
    toast(`Stored fleet data could not be read: ${error.message}`);
  }
  render();
}

main().catch(fail);
