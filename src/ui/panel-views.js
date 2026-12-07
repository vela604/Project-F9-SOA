// sim-full panel renderers (S18/S19, Plan §9.2).
//
// Every entry is `(app) => ({ el, update? })`. `app` is the sim-full controller; it owns the world,
// the render loop and the layout, and exposes the actions a panel may take. Views keep their DOM and
// `update()` refreshes text/plots in place, so sliders keep focus while telemetry churns at 20 Hz.
//
// Nothing here decides physics: commands go through the deck/bus, time through the S15 controls,
// telemetry through the recorder. A failed action is shown to the user (app.toast) and never hidden.

import { CONTROL, DEFAULTS } from '../config/constants.js';
import { DEG } from '../config/units.js';
import { GLOSSARY, searchGlossary } from './glossary.js';
import { CAMERA_RIG_INFO, CAMERA_RIG_IDS } from '../render/camera-rigs.js';
import { QUALITY_IDS } from '../render/quality.js';
import { ENVIRONMENT_FIELDS } from './environment-panel.js';
import { CHEAT_ACTIONS } from './cheat-panel.js';
import { THEME } from './theme.js';
import { clear, el, num, row, select, slider, textInput } from './dom.js';

const GRAPH_W = 286;
const GRAPH_H = 128;

const severityColor = (severity) => ({
  danger: THEME.color.danger,
  warn: THEME.color.warn,
  ok: THEME.color.ok,
  accent: THEME.color.accent,
  info: THEME.color.muted,
}[severity] ?? THEME.color.muted);

const channelLabel = (id) => id.replace(/([a-z])([A-Z])/g, '$1 $2').replace(/^./, (c) => c.toUpperCase());

function telemetry(app) {
  const table = el('div', { class: 'telemetry' });
  return {
    el: table,
    update() {
      const bodyId = app.state.focusBodyId;
      const channels = app.models.telemetry.read(bodyId);
      table.replaceChildren(
        el('div', { class: 'panel-note', text: `body ${bodyId}` }),
        ...channels.map((channel) => el('div', { class: 'metric' }, [
          el('span', { class: 'metric-label', text: channelLabel(channel.id) }),
          el('span', { class: 'metric-value', text: channel.text }),
        ])),
      );
    },
  };
}

function graphs(app) {
  const channelSelect = select({
    options: app.models.graphs.channels().map((channel) => ({ value: channel.id, label: `${channel.id} [${channel.unit}]` })),
    value: app.state.graphChannel,
    onChange: (value) => {
      app.state.graphChannel = value;
      update();
    },
  });
  const path = el('path', { d: '', fill: 'none', stroke: THEME.color.accent, 'stroke-width': '1.5' });
  const svg = el('svg', {
    class: 'graph',
    viewBox: `0 0 ${GRAPH_W} ${GRAPH_H}`,
    role: 'img',
    'aria-label': 'channel graph',
  }, [
    el('rect', { x: 0, y: 0, width: GRAPH_W, height: GRAPH_H, fill: THEME.color.background }),
    ...[0, 0.25, 0.5, 0.75, 1].map((fraction) => el('line', {
      x1: 0, x2: GRAPH_W, y1: GRAPH_H * fraction, y2: GRAPH_H * fraction,
      stroke: THEME.color.grid, 'stroke-width': 0.5,
    })),
    path,
  ]);
  const range = el('div', { class: 'panel-note' });
  const root = el('div', { class: 'graph-panel' }, [channelSelect, svg, range]);

  function update() {
    const drawn = app.models.graphs.path({
      channelId: app.state.graphChannel,
      bodyId: app.state.focusBodyId,
      width: GRAPH_W,
      height: GRAPH_H,
      padding: 6,
    });
    path.setAttribute('d', drawn.d);
    range.textContent = drawn.points.length > 0 ? `${num(drawn.min, 1)} … ${num(drawn.max, 1)}` : 'no samples yet';
  }

  update();
  return { el: root, update };
}

function events(app) {
  const list = el('div', { class: 'timeline' });
  return {
    el: list,
    update() {
      const rows = app.models.timeline.rows();
      if (rows.length === 0) {
        list.replaceChildren(el('div', { class: 'panel-note', text: 'No events yet.' }));
        return;
      }
      list.replaceChildren(...rows.map((entry) => el('div', { class: 'timeline-row' }, [
        el('span', { class: 'timeline-time', text: entry.time, style: `color:${severityColor(entry.severity)}` }),
        el('span', { class: 'timeline-label', text: entry.label }),
      ])));
    },
  };
}

function bodies(app) {
  const list = el('div', { class: 'cards' });
  return {
    el: list,
    update() {
      const cards = app.models.cards.list();
      list.replaceChildren(...cards.map((card) => el('div', { class: `card${card.focused ? ' focused' : ''}` }, [
        el('div', { class: 'card-head' }, [
          el('span', { class: 'card-title', text: card.id }),
          el('span', { class: 'panel-note', text: card.stages.join(' · ') }),
        ]),
        el('div', { class: 'card-line', text: `${num((card.massKg ?? 0) / 1000, 1)} t · ${card.parts ?? '?'} parts${card.legsDeploy === null ? '' : ` · legs ${(card.legsDeploy * 100).toFixed(0)} %`}` }),
        el('div', { class: 'card-line', text: card.altitudeM === null ? '' : `alt ${num(card.altitudeM / 1000, 1)} km · ${num(card.speedMps, 0)} m/s` }),
        el('div', { class: 'card-actions' }, [
          el('button', { type: 'button', text: 'focus', onclick: () => app.setFocus(card.id) }),
          el('button', { type: 'button', text: 'follow', onclick: () => app.followBody(card.id) }),
          el('select', {
            'aria-label': `camera for ${card.id}`,
            onchange: (event) => app.setBodyCamera(card.id, event.target.value),
          }, CAMERA_RIG_IDS.map((id) => el('option', { value: id, text: CAMERA_RIG_INFO[id].label }))),
        ]),
      ])));
    },
  };
}

function commandDeck(app) {
  const status = el('div', { class: 'panel-note' });
  const root = el('div', { class: 'deck' }, [status]);

  let deck;
  try {
    deck = app.commandDeck();
  } catch (error) {
    status.textContent = `No controllable body: ${error.message}`;
    return { el: root };
  }
  const info = deck.describe();
  const guarded = (fn) => (...args) => {
    try {
      fn(...args);
      status.textContent = '';
    } catch (error) {
      status.textContent = error.message;
    }
  };

  if (info.engines.length === 0) root.append(el('div', { class: 'panel-note', text: 'This body has no engines.' }));

  for (const stage of info.stages) {
    const stageEngines = info.engines.filter((engine) => (engine.stage ?? '(no stage)') === stage.stage);
    const gimballed = stageEngines.filter((engine) => engine.gimbal).map((engine) => engine.engineId);
    const throttleLabel = el('span', { class: 'value', text: '100 %' });
    root.append(el('div', { class: 'deck-group' }, [
      el('div', { class: 'deck-title', text: `Stage ${stage.stage} · ${stageEngines.length} engines` }),
      row('Throttle', [slider({
        min: 0, max: 1, step: 0.05, value: 1,
        onInput: guarded((value) => {
          throttleLabel.textContent = `${(value * 100).toFixed(0)} %`;
          deck.throttleStage(stage.stage, value);
        }),
      }), throttleLabel]),
      el('div', { class: 'deck-buttons' }, [
        el('button', { type: 'button', text: 'Ignite', onclick: guarded(() => deck.igniteStage(stage.stage, 1)) }),
        el('button', { type: 'button', text: 'Shut down', onclick: guarded(() => deck.shutdownStage(stage.stage)) }),
      ]),
      ...(gimballed.length === 0 ? [] : [(() => {
        const pitch = el('span', { class: 'value', text: '0.0°' });
        const yaw = el('span', { class: 'value', text: '0.0°' });
        return el('div', {}, [
          row('Gimbal pitch', [slider({
            min: -5, max: 5, step: 0.1, value: 0,
            onInput: guarded((deg) => {
              pitch.textContent = `${deg.toFixed(1)}°`;
              for (const engineId of gimballed) deck.gimbal(engineId, deg * DEG, 0);
            }),
          }), pitch]),
          row('Gimbal yaw', [slider({
            min: -5, max: 5, step: 0.1, value: 0,
            onInput: guarded((deg) => {
              yaw.textContent = `${deg.toFixed(1)}°`;
              for (const engineId of gimballed) deck.gimbal(engineId, 0, deg * DEG);
            }),
          }), yaw]),
        ]);
      })()]),
    ]));
  }

  if (info.legSets.length > 0) {
    const label = el('span', { class: 'value', text: `${((app.bodyLegs() ?? 0) * 100).toFixed(0)} %` });
    root.append(el('div', { class: 'deck-group' }, [
      el('div', { class: 'deck-title', text: 'Landing hardware' }),
      row('Legs', [slider({
        min: 0, max: 1, step: 0.05, value: app.bodyLegs() ?? 0,
        onInput: guarded((value) => {
          label.textContent = `${(value * 100).toFixed(0)} %`;
          deck.legs(value);
        }),
      }), label]),
    ]));
  }

  if (info.fins.length > 0) {
    const finSelect = select({ options: info.fins, value: info.fins[0] });
    const label = el('span', { class: 'value', text: '0.0°' });
    root.append(el('div', { class: 'deck-group' }, [
      el('div', { class: 'deck-title', text: 'Grid fins' }),
      row('Fin', [finSelect]),
      row('Deflection', [slider({
        min: -CONTROL.gridFin.maxAngleRad, max: CONTROL.gridFin.maxAngleRad, step: 0.01, value: 0,
        onInput: guarded((rad) => {
          label.textContent = `${(rad / DEG).toFixed(1)}°`;
          deck.fin(finSelect.value, rad);
        }),
      }), label]),
    ]));
  }

  if (info.rcs.length > 0) {
    const thrusterSelect = select({ options: info.rcs.map((entry) => entry.thrusterId), value: info.rcs[0].thrusterId });
    const label = el('span', { class: 'value', text: '0 %' });
    root.append(el('div', { class: 'deck-group' }, [
      el('div', { class: 'deck-title', text: 'RCS' }),
      row('Thruster', [thrusterSelect]),
      row('Duty', [slider({
        min: 0, max: 1, step: 0.05, value: 0,
        onInput: guarded((value) => {
          label.textContent = `${(value * 100).toFixed(0)} %`;
          deck.rcs(thrusterSelect.value, value);
        }),
      }), label]),
    ]));
  }

  root.append(el('div', { class: 'deck-group' }, [
    el('div', { class: 'deck-title', text: 'Flight events' }),
    el('div', { class: 'deck-buttons' }, [
      el('button', { type: 'button', text: 'Release clamps', onclick: guarded(() => deck.releaseClamps()) }),
      ...(info.stageSeparations.length === 0 ? [] : [(() => {
        const stageSelect = select({
          options: info.stageSeparations.map((plan) => ({ value: String(plan.index), label: plan.label })),
          value: String(info.stageSeparations[0].index),
        });
        return el('span', { class: 'deck-inline' }, [stageSelect, el('button', {
          type: 'button', text: 'Separate stage', onclick: guarded(() => deck.separateStages(Number(stageSelect.value))),
        })]);
      })()]),
      el('button', {
        type: 'button', text: 'Split fairing', disabled: info.fairingPairs.length === 0,
        onclick: guarded(() => deck.splitFairing(0)),
      }),
    ]),
  ]));

  return { el: root };
}

function fueling(app) {
  const master = el('span', { class: 'value', text: `${(app.models.fueling.masterFraction() * 100).toFixed(0)} %` });
  const rows = el('div', { class: 'tanks' });
  const root = el('div', { class: 'deck' }, [
    el('div', { class: 'deck-group' }, [
      el('div', { class: 'deck-title', text: 'Master load' }),
      row('Percent', [slider({
        min: 0, max: 1, step: 0.01, value: app.models.fueling.masterFraction(),
        onInput: (value) => app.loadMaster(value),
      }), master]),
      el('div', { class: 'panel-note', text: 'Fractions are of routed capacity; fuel and oxidizer follow the mixture ratio.' }),
    ]),
    rows,
  ]);

  function update() {
    master.textContent = `${(app.models.fueling.masterFraction() * 100).toFixed(0)} %`;
    rows.replaceChildren(...app.models.fueling.rows().map((tank) => {
      const label = el('span', { class: 'value', text: `${(tank.fillFraction * 100).toFixed(0)} % · ${num(tank.propellantMassKg / 1000, 1)} t` });
      return el('div', { class: 'tank' }, [
        el('div', { class: 'row-label', text: `${tank.id} (${tank.propellantId})` }),
        row('Tank', [slider({
          min: 0, max: 1, step: 0.01, value: tank.fillFraction,
          onInput: (value) => {
            label.textContent = `${(value * 100).toFixed(0)} %`;
            app.loadTank(tank.id, value);
          },
        }), label]),
      ]);
    }));
  }

  update();
  return { el: root, update };
}

function environment(app) {
  const fields = new Map();
  const controls = ENVIRONMENT_FIELDS.map((field) => {
    let input;
    if (field.type === 'enum') {
      input = select({ options: field.options, value: app.models.environment.get(field.key), onChange: (value) => app.models.environment.set(field.key, value) });
    } else if (field.type === 'boolean') {
      input = el('input', {
        type: 'checkbox',
        onchange: (event) => app.models.environment.set(field.key, event.target.checked),
      });
      input.checked = app.models.environment.get(field.key) === true;
    } else {
      input = el('input', {
        type: 'number', value: String(app.models.environment.get(field.key)),
        min: String(field.min), max: String(field.max), step: 'any',
        oninput: (event) => {
          try {
            app.models.environment.set(field.key, Number(event.target.value));
          } catch (error) {
            app.toast(error.message);
          }
        },
      });
    }
    fields.set(field.key, input);
    return row(`${field.label}${field.unit ? ` [${field.unit}]` : ''}`, [input]);
  });
  const note = el('div', { class: 'panel-note' });
  const root = el('div', { class: 'deck' }, [
    ...controls,
    note,
    el('div', { class: 'deck-buttons' }, [
      el('button', { type: 'button', text: 'Apply & restart', onclick: () => app.restartWorld() }),
    ]),
  ]);
  return {
    el: root,
    update() {
      note.textContent = app.models.environment.restartRequired
        ? 'These settings apply to a new simulation: Apply & restart.'
        : 'Applied to the running simulation.';
    },
  };
}

function time(app) {
  const status = el('div', { class: 'panel-note' });
  const pauseButton = el('button', { type: 'button', text: 'Pause', onclick: () => { app.togglePause(); update(); } });
  const stopSelect = select({
    options: [
      { value: '', label: 'no stop' },
      { value: 'meco', label: 'MECO' },
      { value: 'separation', label: 'separation' },
      { value: 'max_q', label: 'max Q' },
      { value: 'touchdown', label: 'touchdown' },
    ],
    value: '',
  });
  const root = el('div', { class: 'time-panel' }, [
    el('div', { class: 'deck-buttons' }, [
      pauseButton,
      el('button', { type: 'button', text: 'Step', onclick: () => { app.stepOnce(); update(); } }),
      el('button', { type: 'button', text: 'T+10 s', onclick: () => { app.fastForward(10, stopSelect.value); update(); } }),
      el('button', { type: 'button', text: 'T+30 s', onclick: () => { app.fastForward(30, stopSelect.value); update(); } }),
    ]),
    row('Scale', [select({
      options: app.models.time.scales().map((scale) => ({ value: String(scale), label: `${scale}x` })),
      value: String(app.models.time.status().scale),
      onChange: (value) => app.setTimeScale(Number(value)),
    }), stopSelect]),
    status,
  ]);
  function update() {
    const current = app.models.time.status();
    status.textContent = `tick ${current.tick} · T+${current.seconds.toFixed(1)} s · ${current.scale}x${current.paused ? ' · paused' : ''}`;
    pauseButton.textContent = current.paused ? 'Resume' : 'Pause';
  }
  update();
  return { el: root, update };
}

function camera(app) {
  const buttons = new Map();
  const make = (id, label) => {
    const node = el('button', {
      type: 'button', text: label, dataset: { camera: id },
      onclick: () => app.setCameraMode(id),
    });
    buttons.set(id, node);
    return node;
  };
  const planet = el('button', {
    type: 'button', text: 'Planet view',
    onclick: () => app.togglePlanet(),
  });
  const scenery = el('button', {
    type: 'button', text: 'Base scenery',
    onclick: () => app.toggleScenery(),
  });
  const showoff = el('button', {
    type: 'button', text: 'Showoff vehicles',
    onclick: () => app.toggleShowVehicles(),
  });
  const root = el('div', { class: 'camera-panel' }, [
    el('div', { class: 'deck-buttons' }, [
      make('local', 'Local'),
      ...CAMERA_RIG_IDS.map((id) => make(id, CAMERA_RIG_INFO[id].label)),
    ]),
    el('div', { class: 'deck-buttons' }, [planet, scenery, showoff]),
  ]);
  function update() {
    for (const [id, node] of buttons) node.setAttribute('aria-pressed', String(app.state.cameraMode === id));
    planet.setAttribute('aria-pressed', String(app.render.planet.visible));
    scenery.setAttribute('aria-pressed', String(app.scenery.visible));
    showoff.setAttribute('aria-pressed', String(app.state.showVehicles === true));
  }
  update();
  return { el: root, update };
}

function quality(app) {
  return {
    el: el('div', { class: 'deck-buttons' }, QUALITY_IDS.map((id) => el('button', {
      type: 'button', text: id, dataset: { quality: id },
      'aria-pressed': String(id === app.state.quality),
      onclick: () => app.setQuality(id),
    }))),
  };
}

function glossary() {
  const list = el('div', { class: 'glossary' });
  const search = textInput({ placeholder: 'search terms', onInput: () => draw(search.value) });
  function draw(query) {
    list.replaceChildren(...searchGlossary(query).map((entry) => el('div', { class: 'glossary-row' }, [
      el('span', { class: 'glossary-term', text: entry.term }),
      el('span', { class: 'panel-note', text: entry.definition }),
    ])));
  }
  draw('');
  return { el: el('div', {}, [search, list, el('div', { class: 'panel-note', text: `${GLOSSARY.length} terms` })]) };
}

function cheat(app) {
  const status = el('div', { class: 'panel-note' });
  const actionSelect = select({
    options: CHEAT_ACTIONS.map((action) => ({ value: action.id, label: action.title })),
    value: CHEAT_ACTIONS[0].id,
    onChange: () => drawFields(),
  });
  const fields = el('div', { class: 'cheat-fields' });
  const inputs = new Map();

  function drawFields() {
    inputs.clear();
    const action = CHEAT_ACTIONS.find((entry) => entry.id === actionSelect.value);
    fields.replaceChildren(...(action.fields.length === 0
      ? [el('div', { class: 'panel-note', text: action.description })]
      : action.fields.map((field) => {
        const input = field.type === 'boolean'
          ? el('input', { type: 'checkbox' })
          : el('input', {
            type: field.type === 'text' ? 'text' : 'number',
            step: 'any',
            ...(field.min === undefined ? {} : { min: String(field.min) }),
            ...(field.max === undefined ? {} : { max: String(field.max) }),
          });
        inputs.set(field.key, { field, input });
        return row(field.label, [input]);
      })));
  }

  function values() {
    const out = {};
    for (const [key, { field, input }] of inputs) {
      if (field.type === 'boolean') out[key] = input.checked;
      else if (field.type === 'vector3' || field.type === 'vector4') {
        out[key] = input.value.split(',').map((part) => Number(part.trim()));
      } else if (field.type === 'text') out[key] = input.value;
      else out[key] = Number(input.value);
    }
    return out;
  }

  drawFields();
  return {
    el: el('div', { class: 'deck' }, [
      el('div', { class: 'panel-note', text: 'Every cheat flags the run and is logged as an event.' }),
      row('Action', [actionSelect]),
      fields,
      el('div', { class: 'deck-buttons' }, [
        el('button', { type: 'button', text: 'Apply', onclick: () => {
          try {
            app.models.cheat.apply(actionSelect.value, values());
            status.textContent = 'Applied. Run is flagged as cheated.';
            app.toast('Cheat applied: run flagged');
          } catch (error) {
            status.textContent = error.message;
          }
        } }),
      ]),
      status,
    ]),
  };
}

function quicksave(app) {
  let label = 'quick';
  const status = el('div', { class: 'panel-note' });
  const list = el('div', { class: 'checkpoints' });
  const input = textInput({ value: label, onInput: (value) => { label = value; } });
  function update() {
    list.replaceChildren(...app.models.quicksave.list().map((entry) => el('div', { class: 'checkpoint' }, [
      el('span', { text: entry.label }),
      el('span', { class: 'panel-note', text: `tick ${entry.tick ?? '?'}` }),
      el('button', { type: 'button', text: 'load', onclick: () => {
        try {
          app.models.quicksave.load(entry.label);
          status.textContent = `Restored ${entry.label}.`;
        } catch (error) {
          status.textContent = error.message;
        }
        update();
      } }),
    ])));
  }
  update();
  return {
    el: el('div', { class: 'deck' }, [
      row('Label', [input]),
      el('div', { class: 'deck-buttons' }, [
        el('button', { type: 'button', text: 'Save', onclick: () => {
          try {
            const saved = app.models.quicksave.save(label);
            status.textContent = `Saved ${saved.label} at tick ${saved.tick}.`;
          } catch (error) {
            status.textContent = error.message;
          }
          update();
        } }),
        el('button', { type: 'button', text: 'Clear', onclick: () => {
          app.models.quicksave.clear();
          status.textContent = 'Checkpoints cleared.';
          update();
        } }),
      ]),
      list,
      status,
    ]),
    update,
  };
}

function layout(app) {
  const list = el('div', { class: 'layout-list' });
  const status = el('div', { class: 'panel-note' });
  const importBox = el('textarea', { rows: '4', placeholder: 'paste a layout JSON document' });
  function update() {
    list.replaceChildren(...app.layout.panels().map((panel) => el('div', { class: 'layout-row' }, [
      el('span', { class: 'layout-title', text: panel.title }),
      select({
        options: ['left', 'right', 'bottom', 'float'],
        value: panel.dock,
        onChange: (value) => app.setPanelDock(panel.id, value),
      }),
      el('button', { type: 'button', text: panel.hidden ? 'show' : 'hide', onclick: () => app.togglePanelHidden(panel.id) }),
      el('button', { type: 'button', text: '↑', onclick: () => app.movePanel(panel.id, -1) }),
      el('button', { type: 'button', text: '↓', onclick: () => app.movePanel(panel.id, 1) }),
    ])));
  }
  update();
  return {
    el: el('div', { class: 'deck' }, [
      el('div', { class: 'deck-title', text: 'Workspaces' }),
      el('div', { class: 'deck-buttons' }, app.layout.listPresets().map((preset) => el('button', {
        type: 'button', text: preset.title, title: preset.description,
        onclick: () => app.applyWorkspace(preset.id),
      }))),
      el('div', { class: 'deck-title', text: 'Panels' }),
      list,
      el('div', { class: 'deck-buttons' }, [
        el('button', { type: 'button', text: 'Export layout', onclick: () => app.exportLayout() }),
        el('button', { type: 'button', text: 'Default layout', onclick: () => { app.layout.reset(); app.layoutChanged(); } }),
      ]),
      importBox,
      el('div', { class: 'deck-buttons' }, [
        el('button', { type: 'button', text: 'Import layout', onclick: () => {
          try {
            const result = app.importLayout(importBox.value);
            status.textContent = `Imported ${result.applied.length} panel(s)${result.ignored.length ? `, ignored ${result.ignored.join(', ')}` : ''}.`;
          } catch (error) {
            status.textContent = error.message;
          }
        } }),
      ]),
      status,
    ]),
    update,
  };
}

export const PANEL_VIEWS = Object.freeze({
  telemetry,
  graphs,
  events,
  'command-deck': commandDeck,
  fueling,
  bodies,
  environment,
  time,
  camera,
  quality,
  glossary,
  quicksave,
  cheat,
  layout,
});

export const UI_REFRESH_MS = 1000 / DEFAULTS.ui.refreshHz;
