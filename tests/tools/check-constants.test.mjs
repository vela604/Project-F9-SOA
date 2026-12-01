import * as C from '../../src/config/constants.js';
import { checkConstants, matchLiteral } from '../../tools/check-constants.mjs';
import { assert, test } from '../harness.mjs';
import { runScript, withTempDir } from '../helpers.mjs';

test('the repository passes the constants scan', () => {
  const { scanned, problems } = checkConstants();
  assert.ok(scanned > 0);
  assert.deepEqual(problems, []);
});

test('a planted 9.80665 makes the script fail and names the file and line', async () => {
  await withTempDir({ 'src/math/bad.js': '// fine\nexport const g = 9.80665;\n' }, (root) => {
    const run = runScript('tools/check-constants.mjs', ['--root', root]);
    assert.equal(run.status, 1, run.stdout + run.stderr);
    assert.match(run.stderr, /src\/math\/bad\.js:2 .*9\.80665 duplicates G0/);
  });
});

test('a clean tree makes the script succeed', async () => {
  await withTempDir({ 'src/math/ok.js': 'export const half = 0.5;\n' }, (root) => {
    const run = runScript('tools/check-constants.mjs', ['--root', root]);
    assert.equal(run.status, 0, run.stdout + run.stderr);
  });
});

test('an empty tree fails rather than passing vacuously', async () => {
  await withTempDir({}, (root) => {
    assert.equal(runScript('tools/check-constants.mjs', ['--root', root]).status, 1);
  });
});

test('literals listed in Plan §4.2 are caught', () => {
  for (const text of ['9.80665', '6371000', '3.986e14', '80', '0.0125']) {
    assert.notEqual(matchLiteral(text), null, text);
  }
});

test('current SIM_HZ and DT are caught, in any spelling', () => {
  assert.notEqual(matchLiteral(String(C.SIM_HZ)), null);
  assert.notEqual(matchLiteral(String(C.DT)), null);
  assert.notEqual(matchLiteral('8e1'), null);
  assert.notEqual(matchLiteral('80.0'), null);
});

test('rounded, reformatted and derived copies of physical constants are caught', () => {
  const cases = ['9.81', '9.806_65', '6378137', '6356752.3', '298.257223563', '7.292115e-5',
    '398600441800000', '1.08263e-3', '8.314', '287.05', '101325', '288.15', '1.225', '1361',
    '149597870700', '299792458'];
  for (const text of cases) assert.notEqual(matchLiteral(text), null, text);
});

test('ordinary numbers are not flagged', () => {
  const cases = ['0', '1', '2', '0.5', '3', '1.4', '180', '200', '404', '1000', '3600', '86400',
    '0.3048', '273.15', '1e-9', '0x50', '9.7', '8080'];
  const isTime = (text) => Number(text) === C.SIM_HZ || Number(text) === C.DT;
  for (const text of cases) {
    assert.equal(matchLiteral(text, { time: !isTime(text) }), null, text);
  }
});

test('rate literals are checked in src, not in tools or unit factors', async () => {
  const code = `export const rate = ${C.SIM_HZ};\n`;
  const files = { 'src/sim/a.js': code, 'src/config/units.js': code, 'tools/a.mjs': code };
  await withTempDir(files, (root) => {
    assert.deepEqual(checkConstants(root).problems.map((p) => p.file), ['src/sim/a.js']);
  });
});

test('constants.js is exempt; comments and strings are ignored; tools are scanned', async () => {
  const files = {
    'src/config/constants.js': 'export const G0 = 9.80665;\n',
    'src/math/doc.js': "// 9.80665\nexport const label = 'g = 9.80665';\n",
    'tools/bad.mjs': 'const mu = 3.986004418e14;\n',
  };
  await withTempDir(files, (root) => {
    assert.deepEqual(checkConstants(root).problems.map((p) => p.file), ['tools/bad.mjs']);
  });
});

test('inline HTML scripts are scanned with correct line numbers', async () => {
  const html = '<p>9.80665</p>\n<script type="importmap">{"v": 9.80665}</script>\n' +
    '<script type="module">\nconst g = 9.80665;\n</script>\n';
  await withTempDir({ 'src/ui/pages/p.html': html }, (root) => {
    const { problems } = checkConstants(root);
    assert.deepEqual(problems.map((p) => p.line), [4]);
  });
});
