import { test, assert } from '../harness.mjs';
import { PANEL_GROUPS, DOCK_ZONES, createPanelRegistry } from '../../src/ui/panel-registry.js';
import { SIM_PANELS, SIM_WORKSPACES, SIM_WORKSPACE_IDS, createSimPanelRegistry } from '../../src/ui/sim-panels.js';

test('panel registry: builds an immutable catalogue with per-panel defaults', () => {
  const registry = createPanelRegistry([
    { id: 'alpha', title: 'Alpha', group: 'flight', defaultDock: 'left', defaultOrder: 1 },
    { id: 'beta', title: 'Beta', group: 'view', defaultDock: 'float', defaultOrder: 0 },
  ]);
  assert.equal(registry.size, 2);
  assert.deepEqual(registry.ids(), ['alpha', 'beta']);
  assert.equal(registry.get('alpha').title, 'Alpha');
  assert.equal(registry.find('nope'), null);
  assert.equal(registry.byGroup('view').length, 1);
  const defaults = registry.defaults();
  assert.deepEqual(defaults.beta, { dock: 'float', order: 0, collapsed: false, hidden: false, rect: null });
  assert.ok(Object.isFrozen(registry.list()));
  assert.ok(Object.isFrozen(defaults.alpha));
});

test('panel registry: rejects duplicate ids, bad ids, groups and docks', () => {
  assert.throws(() => createPanelRegistry([{ id: 'a', title: 'A' }, { id: 'a', title: 'B' }]), /already registered/);
  assert.throws(() => createPanelRegistry([{ id: 'Bad Id', title: 'A' }]), /must match/);
  assert.throws(() => createPanelRegistry([{ id: 'a', title: '' }]), /non-empty/);
  assert.throws(() => createPanelRegistry([{ id: 'a', title: 'A', group: 'nope' }]), /must be one of/);
  assert.throws(() => createPanelRegistry([{ id: 'a', title: 'A', defaultDock: 'top' }]), /must be one of/);
  assert.throws(() => createPanelRegistry([{ id: 'a', title: 'A', defaultOrder: -1 }]), /non-negative/);
  assert.throws(() => createPanelRegistry('nope'), /must be an array/);
});

test('sim panel catalogue covers every planned panel and every layout group', () => {
  const registry = createSimPanelRegistry();
  const ids = registry.ids();
  for (const required of [
    'command-deck', 'fueling', 'environment', 'time', 'cheat', 'quicksave', 'camera',
    'quality', 'telemetry', 'graphs', 'events', 'bodies', 'glossary', 'layout',
  ]) {
    assert.ok(ids.includes(required), `missing panel ${required}`);
  }
  for (const group of PANEL_GROUPS) {
    assert.ok(registry.byGroup(group).length > 0, `no panel in group ${group}`);
  }
  for (const panel of registry.list()) assert.ok(DOCK_ZONES.includes(panel.defaultDock));
  assert.deepEqual(SIM_WORKSPACE_IDS, ['Ascent', 'Staging', 'Landing', 'Orbit', 'Debug']);
  for (const id of SIM_WORKSPACE_IDS) {
    const preset = SIM_WORKSPACES[id];
    assert.ok(preset.description.length > 0);
    for (const panelId of Object.keys(preset.panels)) assert.ok(registry.has(panelId), `${id} names unknown panel ${panelId}`);
  }
  assert.equal(SIM_PANELS.length, registry.size);
});
