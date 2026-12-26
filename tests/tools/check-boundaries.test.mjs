import { checkBoundaries, findImports, violation } from '../../tools/check-boundaries.mjs';
import { assert, test } from '../harness.mjs';
import { runScript, withTempDir } from '../helpers.mjs';

const ok = (from, spec) => assert.equal(violation(from, spec), null, `${from} -> ${spec}`);
const bad = (from, spec) => assert.notEqual(violation(from, spec), null, `${from} -> ${spec}`);

test('the repository passes the boundary scan', () => {
  const { scanned, problems } = checkBoundaries();
  assert.ok(scanned > 0);
  assert.deepEqual(problems, []);
});

test('core layers import earlier layers, never later ones', () => {
  const order = ['math', 'frames', 'world', 'parts', 'vehicle', 'sim', 'sensors', 'prism'];
  order.forEach((from, i) => {
    order.forEach((to, j) => {
      (j <= i ? ok : bad)(`${from}/a.js`, `../${to}/b.js`);
    });
    ok(`${from}/a.js`, '../config/constants.js');
  });
  bad('config/units.js', '../math/vec3.js');
});

test('gnc sees only sensors, the bus, math and config', () => {
  ok('gnc/a.js', '../sensors/imu.js');
  ok('gnc/a.js', '../sim/bus.js');
  ok('gnc/a.js', '../math/vec3.js');
  ok('gnc/a.js', '../config/constants.js');
  ok('gnc/onboard-model/a.js', '../../sim/bus.js');
  for (const spec of ['../sim/state.js', '../sim/core.js', '../world/earth.js',
    '../vehicle/aero.js', '../prism/a.js']) bad('gnc/a.js', spec);
});

test('no core layer imports render or ui', () => {
  for (const layer of ['config', 'math', 'frames', 'world', 'parts', 'vehicle', 'sim', 'sensors',
    'gnc', 'prism', 'data']) {
    bad(`${layer}/a.js`, '../render/scene.js');
    bad(`${layer}/a.js`, '../ui/panels/p.js');
  }
});

test('render and ui may read sim and use packages; render may not import ui', () => {
  ok('render/a.js', '../sim/state.js');
  ok('ui/panels/a.js', '../../sim/snapshot.js');
  ok('ui/a.js', '../render/scene.js');
  ok('render/a.js', 'three');
  bad('render/a.js', '../ui/a.js');
  bad('ui/a.js', '../gnc/a.js');
});

test('view sits between core and render/ui, never importing packages or node builtins', () => {
  for (const layer of ['config', 'math', 'frames', 'world', 'parts', 'vehicle', 'sim', 'sensors', 'gnc', 'prism', 'data']) {
    bad(`${layer}/a.js`, '../view/transport.js');
  }
  ok('view/snapshot-layout.js', './interpolate.js');
  ok('view/transport.js', '../sim/core.js');
  ok('view/transport.js', '../world/sites.js');
  ok('view/transport.js', '../config/constants.js');
  ok('view/worker-host.js', './snapshot-layout.js');
  bad('view/transport.js', '../render/scene.js');
  bad('view/transport.js', '../ui/controller.js');
  bad('view/transport.js', '../gnc/noop.js');
  bad('view/transport.js', 'three');
  bad('view/transport.js', 'node:fs');
  bad('view/transport.js', null);
  ok('render/scene.js', '../view/interpolate.js');
  ok('render/scene.js', '../view/transport.js');
  ok('ui/controller.js', '../view/interpolate.js');
  ok('ui/controller.js', '../view/transport.js');
});

test('core may not import packages, URLs, absolute paths or files outside src', () => {
  bad('sim/core.js', 'three');
  bad('math/a.js', 'https://example.invalid/x.js');
  bad('math/a.js', '/src/math/b.js');
  bad('math/a.js', '../../tools/serve.mjs');
  bad('math/a.js', null);
});

test('only *-node.js files may import Node builtins', () => {
  ok('sim/runner-node.js', 'node:fs');
  bad('sim/core.js', 'node:fs');
  bad('sim/runner-node.js', '../ui/a.js');
});

test('every import form is found; lookalikes in comments and strings are not', () => {
  const source = `
    import a from 'a';
    import { b, from } from "b";
    import * as c from 'c';
    import 'd';
    export { e } from 'e';
    export * from 'f';
    export * as g from 'g';
    const h = await import('h');
    const i = await import(\`i\`);
    const j = await import(name);
    const k = await import('k/' + name);
    const l = \`\${await import('l')}\`;
    // import x from 'no1';
    const s = "import y from 'no2'";
    export const from2 = 'no3';
    export function f() { return import.meta.url; }
    export { a };
    obj.import('no4');
  `;
  assert.deepEqual(findImports(source).map((i) => i.specifier),
    ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i', null, null, 'l']);
});

test('the script fails on a violation and names the file and line', async () => {
  const files = { 'src/sim/core.js': "// x\nimport '../render/scene.js';\n" };
  await withTempDir(files, (root) => {
    const run = runScript('tools/check-boundaries.mjs', ['--root', root]);
    assert.equal(run.status, 1);
    assert.match(run.stderr, /src\/sim\/core\.js:2 .*sim may not import render/);
  });
});

test('files outside a known layer are reported; an empty tree fails', async () => {
  await withTempDir({ 'src/loose.js': '', 'src/misc/a.js': '' }, (root) => {
    assert.equal(checkBoundaries(root).problems.length, 2);
  });
  await withTempDir({}, (root) => {
    assert.equal(runScript('tools/check-boundaries.mjs', ['--root', root]).status, 1);
  });
});
