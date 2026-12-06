import { test, assert } from '../harness.mjs';
import { GLOSSARY, searchGlossary } from '../../src/ui/glossary.js';
import { safeFilename, jsonText, recorderCsv, layoutText, downloadText } from '../../src/ui/export.js';
import { createRecorder } from '../../src/sim/recorder.js';
import { createLayout } from '../../src/ui/layout.js';
import { createSimPanelRegistry, SIM_WORKSPACES } from '../../src/ui/sim-panels.js';

test('glossary: case-insensitive search over terms and definitions', () => {
  assert.ok(GLOSSARY.length >= 15);
  assert.deepEqual(searchGlossary('max q').map((entry) => entry.term), ['Max Q']);
  assert.ok(searchGlossary('orbit').some((entry) => entry.term === 'Osculating orbit'));
  assert.equal(searchGlossary('').length, GLOSSARY.length);
  assert.equal(searchGlossary('zzzz').length, 0);
  assert.throws(() => searchGlossary(3), /query must be a string/);
});

test('export: file names are sanitized and JSON is deterministic', () => {
  assert.equal(safeFilename('F9 flight/2026.csv'), 'F9-flight-2026.csv');
  assert.equal(safeFilename('   '), 'export');
  assert.equal(jsonText({ a: 1 }), '{\n  "a": 1\n}');
});

test('export: recorder CSV keeps the channel header order', () => {
  const recorder = createRecorder({ rateHz: 10, channels: [{ id: 'altitude', unit: 'm', get: () => 0 }] });
  recorder.rows.push({ tick: 0, seconds: 0, bodyId: 'a', altitude: 10 });
  recorder.rows.push({ tick: 8, seconds: 0.1, bodyId: 'a', altitude: 20 });
  const csv = recorderCsv(recorder);
  assert.equal(csv, 'tick,seconds,body,altitude\n0,0,a,10\n8,0.1,a,20\n');
});

test('export: a layout export is the layout JSON, and download needs a browser', () => {
  const layout = createLayout({ registry: createSimPanelRegistry(), presets: SIM_WORKSPACES });
  layout.setHidden('cheat');
  const text = layoutText(layout);
  assert.equal(JSON.parse(text).schema, 1);
  assert.throws(() => downloadText('a.txt', 'hello'), /no browser document/);
});
