import { test, assert } from '../harness.mjs';
import { createLayout, LayoutError, LAYOUT_SCHEMA } from '../../src/ui/layout.js';
import { SIM_WORKSPACES, createSimPanelRegistry } from '../../src/ui/sim-panels.js';
import { THEME, themeCss, themeCssVariables } from '../../src/ui/theme.js';

const make = () => createLayout({ registry: createSimPanelRegistry(), presets: SIM_WORKSPACES });

test('layout: defaults come from the registry and zones are dense and ordered', () => {
  const layout = make();
  assert.deepEqual(layout.zone('left').map((p) => p.id), ['telemetry', 'graphs', 'events']);
  assert.deepEqual(layout.zone('bottom').map((p) => p.id), ['time', 'camera', 'quality']);
  layout.zone('right').forEach((panel, index) => assert.equal(panel.order, index));
  assert.equal(layout.panel('telemetry').dock, 'left');
  assert.equal(layout.panel('telemetry').hidden, false);
});

test('layout: dock, float, collapse, hide and reorder are all applied and normalized', () => {
  const layout = make();
  layout.setDock('telemetry', 'right');
  assert.deepEqual(layout.zone('left').map((p) => p.id), ['graphs', 'events']);
  const right = layout.zone('right');
  assert.equal(right.length, 9, 'all right-rail panels plus the moved telemetry');
  right.forEach((panel, index) => assert.equal(panel.order, index));
  assert.ok(right.some((panel) => panel.id === 'telemetry'));

  const floated = layout.setDock('graphs', 'float');
  assert.equal(floated.dock, 'float');
  assert.ok(floated.rect && floated.rect.width > 0, 'floating gets a default rectangle');
  const resized = layout.setRect('graphs', { x: 10, y: 20, width: 400, height: 300 });
  assert.deepEqual(resized.rect, { x: 10, y: 20, width: 400, height: 300 });
  assert.throws(() => layout.setRect('telemetry', { x: 0, y: 0, width: 1, height: 1 }), /only a floating panel/);

  layout.setCollapsed('graphs', true);
  assert.equal(layout.panel('graphs').collapsed, true);
  layout.toggleCollapsed('graphs');
  assert.equal(layout.panel('graphs').collapsed, false);

  layout.setHidden('events');
  assert.equal(layout.panel('events').hidden, true);
  assert.deepEqual(layout.visibleZone('left').map((p) => p.id), []);
  layout.toggleHidden('events');
  assert.equal(layout.panel('events').hidden, false);

  layout.reorder('events', 0);
  assert.deepEqual(layout.visibleZone('left').map((p) => p.id), ['events']);
  layout.setDock('telemetry', 'left');
  layout.move('telemetry', -1);
  assert.deepEqual(layout.visibleZone('left').map((p) => p.id), ['telemetry', 'events']);
});

test('layout: save -> load round-trips exactly and drops unknown panels', () => {
  const layout = make();
  layout.setDock('graphs', 'float');
  layout.setCollapsed('fueling');
  layout.setHidden('glossary');
  const doc = layout.toJSON();
  assert.equal(doc.schema, LAYOUT_SCHEMA);

  const other = make();
  other.load(doc);
  assert.deepEqual(other.toJSON(), doc);

  const imported = other.importJSON(JSON.stringify({
    schema: LAYOUT_SCHEMA,
    panels: [{ id: 'graphs', dock: 'left', order: 0 }, { id: 'gone', dock: 'left' }],
  }));
  assert.deepEqual(imported.applied, ['graphs']);
  assert.deepEqual(imported.ignored, ['gone']);
  assert.equal(other.panel('graphs').dock, 'left');
});

test('layout: a malformed document is refused and leaves the layout untouched', () => {
  const layout = make();
  const before = layout.exportJSON();
  assert.throws(() => layout.load({ schema: 99, panels: [] }), LayoutError);
  assert.throws(() => layout.load({ schema: 1, panels: [{ id: 'graphs', rect: { x: 0, y: 0, width: -1, height: 4 } }] }), /width and height/);
  assert.throws(() => layout.importJSON('{nope'), /not valid JSON/);
  assert.equal(layout.exportJSON(), before);
});

test('layout: workspace presets switch the visible panel set', () => {
  const layout = make();
  layout.applyPreset('Ascent');
  assert.equal(layout.panel('command-deck').hidden, false);
  assert.equal(layout.panel('command-deck').dock, 'right');
  assert.equal(layout.panel('cheat').hidden, true);

  layout.applyPreset('Debug');
  assert.equal(layout.panel('cheat').hidden, false);
  assert.equal(layout.panel('cheat').order, 0);
  assert.equal(layout.panel('command-deck').hidden, true);

  layout.applyPreset('Landing');
  assert.equal(layout.panel('bodies').hidden, false);
  assert.equal(layout.panel('graphs').hidden, true);
  assert.throws(() => layout.applyPreset('Nope'), /no workspace/);
  assert.equal(layout.listPresets().length, 5);
});

test('layout: phone tabs regroup the same panels and the breakpoint decides the container', () => {
  const layout = make();
  layout.applyPreset('Ascent');
  const tabs = layout.phoneTabs();
  assert.deepEqual(tabs.map((tab) => tab.id), ['flight', 'vehicle', 'view']);
  assert.deepEqual(tabs[0].panelIds, ['telemetry', 'graphs', 'events', 'time']);
  assert.ok(layout.isPhone(500));
  assert.ok(!layout.isPhone(1200));
  assert.throws(() => layout.isPhone(-1), /finite number/);
});

test('theme: dark mission-control tokens become deterministic CSS variables', () => {
  const vars = themeCssVariables();
  assert.ok(vars.includes(`--ui-color-accent: ${THEME.color.accent};`));
  assert.ok(vars.includes('--ui-color-background:'));
  assert.ok(vars.includes('--ui-font-family:'));
  assert.ok(vars.includes('--ui-panel-rail-width: 320px;'));
  assert.ok(themeCss(':root').startsWith(':root {'));
  assert.equal(themeCssVariables(), vars, 'token order is stable');
});
