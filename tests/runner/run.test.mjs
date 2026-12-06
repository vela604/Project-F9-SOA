import { readFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { assert, test } from '../harness.mjs';
import { REPO_ROOT, runScript, withTempDir } from '../helpers.mjs';

const harness = pathToFileURL(path.join(REPO_ROOT, 'tests/harness.mjs')).href;
const file = (body) => `import { test, assert } from ${JSON.stringify(harness)};\n${body}\n`;

const run = (files, extra = []) =>
  withTempDir(files, (dir) => runScript('tests/run.mjs', ['--dir', dir, ...extra]));

test('passing sync and async tests exit 0', async () => {
  const res = await run({
    'x/a.test.mjs': file("test('s', () => {}); test('a', async () => assert.ok(true));"),
  });
  assert.equal(res.status, 0, res.stdout + res.stderr);
  assert.match(res.stdout, /PASS: 2\/2/);
});

test('a failing test exits 1 and the others still run', async () => {
  const res = await run({
    'a.test.mjs': file("test('bad', () => assert.equal(1, 2)); test('good', () => {});"),
  });
  assert.equal(res.status, 1);
  assert.match(res.stdout, /FAIL: 1\/2/);
});

test('a rejected async test, a load error and an empty folder all exit 1', async () => {
  const rejected = await run({
    'a.test.mjs': file("test('r', async () => { throw new Error('boom'); });"),
  });
  assert.equal(rejected.status, 1);
  assert.match(rejected.stderr, /boom/);
  const broken = await run({ 'a.test.mjs': 'this is not javascript' });
  assert.equal(broken.status, 1);
  assert.match(broken.stderr, /failed to load/);
  assert.equal((await run({})).status, 1);
});

test('the filter argument selects files', async () => {
  const files = {
    'keep/a.test.mjs': file("test('k', () => {});"),
    'drop/b.test.mjs': file("test('d', () => assert.fail());"),
  };
  const res = await run(files, ['keep']);
  assert.equal(res.status, 0, res.stdout + res.stderr);
});

test('package.json is an ES module with the four scripts', () => {
  const pkg = JSON.parse(readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
  assert.equal(pkg.type, 'module');
  assert.deepEqual(Object.keys(pkg.scripts).sort(), ['bundle', 'check', 'serve', 'test']);
  // The only runtime dependency is Three.js, for the render layer (S16); the core stays
  // dependency-free and check-boundaries enforces that no core file imports it.
  assert.deepEqual(Object.keys(pkg.dependencies ?? {}), ['three']);
  assert.equal(pkg.devDependencies, undefined);
});
