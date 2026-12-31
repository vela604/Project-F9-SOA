// M1-FIX-1 browser-safety guard.
//
// These three fast Node tests make the real-browser failures impossible to reintroduce:
//   1. The browser module graph of every web/ page has ZERO `node:*` imports, ZERO missing files
//      and ZERO syntax errors.
//   2. A pad-clamp `stage.separate` / `fairing.split` bus command never kills stepSimulation();
//      it logs a warning `anomaly` instead.
//   3. The real-WebGL 3D invariants hold: outward engine-bell normals, upward-folding legs,
//      hollow grid-fin frames, a near-field sun light and a launch pad that is not buried.
import { test, assert } from '../harness.mjs';
import { readFileSync, existsSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';
import { createScenario } from '../../src/sim/scenarios.js';
import { stepSimulation } from '../../src/sim/core.js';
import { loadSitesFile } from '../../src/sim/runner-node.js';
import { loadVehicleData, buildOne } from '../vehicle/vehicle-data.mjs';
import { createEphemeris } from '../../src/world/ephemeris.js';
import { createRenderEngine } from '../../src/render/scene.js';
import { buildVehicleMesh, updateArticulation } from '../../src/render/models/vehicle-mesh.js';
import { THREE } from './three-stub.mjs';

const REPO_ROOT = path.resolve(fileURLToPath(new URL('../../', import.meta.url)));
const DATA = loadVehicleData();
const SITES = loadSitesFile();

const WEB_PAGES = [
  'web/simulation.html',
  'web/simulation-pro.html',
  'web/legacy/sim-minimal.html',
  'web/legacy/fleet.html',
  'web/legacy/bases.html',
  'web/legacy/s16-preview.html',
];

/** Extract `import`/`export ... from` and dynamic `import()` specifiers from JS/HTML-module text. */
function importSpecifiers(source) {
  const found = [];
  const patterns = [
    /\b(?:import|export)\s+(?:[^'";]*?\s+from\s+)?['"]([^'"]+)['"]/g,
    /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
  ];
  for (const pattern of patterns) {
    let match;
    while ((match = pattern.exec(source)) !== null) found.push(match[1]);
  }
  return found;
}

/** Every `<script type="module">` in an HTML page: inline body and/or external `src`. */
function moduleScripts(html) {
  const scripts = [];
  const pattern = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi;
  let match;
  while ((match = pattern.exec(html)) !== null) {
    const attrs = match[1] ?? '';
    if (!/\btype\s*=\s*["']module["']/i.test(attrs)) continue;
    const src = /\bsrc\s*=\s*["']([^"']+)["']/i.exec(attrs)?.[1] ?? null;
    scripts.push({ src, body: match[2] ?? '' });
  }
  return scripts;
}

/** Parse an inline module without running it: static imports are stripped, then the body is
 * compiled as an `async` function so top-level await is legal. */
function assertInlineModuleParses(source, label) {
  const stripped = source
    .replace(/^\s*import\s+[^;\n]*?\s+from\s*['"][^'"]+['"];?\s*$/gm, '')
    .replace(/^\s*import\s*['"][^'"]+['"];?\s*$/gm, '')
    .replace(/\bimport\.meta\b/g, "({ url: 'about:blank' })");
  try {
    // eslint-disable-next-line no-new-func
    new Function(`return (async () => {\n${stripped}\n})`);
  } catch (error) {
    throw new Error(`${label}: inline module syntax error: ${error.message}`);
  }
}

function resolveSpecifier(specifier, fromFile) {
  const clean = specifier.split('?')[0].split('#')[0];
  if (clean.startsWith('node:')) return { kind: 'node', target: clean };
  if (!clean.startsWith('.')) return { kind: 'bare', target: clean }; // e.g. the CDN `three` import map
  return { kind: 'relative', target: path.resolve(path.dirname(fromFile), clean) };
}

// ---------------------------------------------------------------------------------------------------
// 1. Browser graph: no node:* specifiers, no missing files, no syntax errors.

test('M1-FIX-1 browser audit: every web/ page graph is node-free, complete and syntactically valid', async () => {
  const visited = new Set();
  const queue = [];
  const relativeFrom = new Map();

  for (const rel of WEB_PAGES) {
    const page = path.join(REPO_ROOT, rel);
    assert.ok(existsSync(page), `${rel} exists`);
    const html = readFileSync(page, 'utf8');
    const scripts = moduleScripts(html);
    assert.ok(scripts.length >= 1, `${rel} has a module entry point`);
    for (const script of scripts) {
      if (script.src) {
        const resolved = resolveSpecifier(script.src, page);
        if (resolved.kind === 'node') assert.fail(`${rel} loads a Node builtin module: "${script.src}"`);
        if (resolved.kind === 'relative') queue.push({ file: resolved.target, from: rel, specifier: script.src });
      }
      if (script.body.trim()) {
        assertInlineModuleParses(script.body, rel);
        for (const specifier of importSpecifiers(script.body)) {
          const resolved = resolveSpecifier(specifier, page);
          if (resolved.kind === 'node') assert.fail(`${rel} imports a Node builtin: "${specifier}"`);
          if (resolved.kind === 'relative') queue.push({ file: resolved.target, from: rel, specifier });
        }
      }
    }
  }

  const javascript = new Set();
  while (queue.length > 0) {
    const { file, from, specifier } = queue.shift();
    if (!existsSync(file)) assert.fail(`${from} imports missing file "${specifier}" (${file})`);
    const key = file;
    if (visited.has(key)) continue;
    visited.add(key);
    assert.ok(/\.(?:m?js)$/.test(file), `${from}: unexpected non-JS browser asset "${specifier}"`);
    javascript.add(file);
    const source = readFileSync(file, 'utf8');
    for (const child of importSpecifiers(source)) {
      const resolved = resolveSpecifier(child, file);
      if (resolved.kind === 'node') assert.fail(`${path.relative(REPO_ROOT, file)} imports a Node builtin: "${child}"`);
      if (resolved.kind === 'relative') {
        queue.push({ file: resolved.target, from: path.relative(REPO_ROOT, file), specifier: child });
        if (!relativeFrom.has(resolved.target)) relativeFrom.set(resolved.target, child);
      }
    }
  }

  assert.ok(javascript.size >= 20, `crawled a real browser graph (${javascript.size} modules)`);
  for (const file of javascript) {
    const label = path.relative(REPO_ROOT, file);
    try {
      await import(`${pathToFileURL(file).href}?browser-audit=1`);
    } catch (error) {
      if (error instanceof SyntaxError) assert.fail(`${label}: syntax error: ${error.message}`);
      // A non-syntax import failure is a different class of bug; surface it rather than hide it.
      assert.fail(`${label}: module failed to load: ${error?.message ?? error}`);
    }
  }
});

// ---------------------------------------------------------------------------------------------------
// 2. Pad-clamp separation commands are recoverable: warn, never crash the tick loop.

test('M1-FIX-1 pad-clamp separation: fairing.split and stage.separate log warnings instead of throwing', () => {
  const rig = createScenario('pad-ready', { data: DATA, sites: SITES });
  assert.ok(rig.body.constraint, 'pad-ready starts with an active pad hold');

  rig.session.bus.enqueue({ type: 'fairing.split', bodyId: rig.body.id, source: 'manual' });
  rig.session.bus.enqueue({ type: 'stage.separate', bodyId: rig.body.id, source: 'manual' });

  assert.doesNotThrow(() => stepSimulation(rig.sim), 'stepSimulation must survive clamp-blocked separations');
  assert.ok(rig.sim.state.tick >= 1, 'the fixed-tick loop advanced');

  const warnings = rig.session.events.log
    .list({ type: 'anomaly' })
    .filter((event) => event.severity === 'warning' && event.data?.kind === 'separation_blocked');
  assert.equal(warnings.length, 2, 'both commands logged a separation_blocked warning');
  assert.ok(warnings.some((event) => event.data.command === 'fairing.split'));
  assert.ok(warnings.some((event) => event.data.command === 'stage.separate'));

  // The direct programmatic API still throws for the S13 unit tests.
  assert.throws(() => rig.session.splitFairing(), /constraint/i, 'session.splitFairing() keeps throwing');
});

// ---------------------------------------------------------------------------------------------------
// 3. Real-WebGL geometry / lighting invariants.

test('M1-FIX-1 3D invariants: outward bells, upward stowed legs, hollow fins, near sun light, buried-pad fix', () => {
  const f9 = buildOne(DATA, 'f9b5');
  const rig = buildVehicleMesh(f9.assembly, { THREE, segments: 10, detailLevel: 'high' });
  try {
    // 3a. Engine bells: ascending profile (outward normals) and DoubleSide so the dark interior reads.
    assert.equal(rig.engines.size, 10);
    for (const [engineId, engine] of rig.engines) {
      const points = engine.mesh.geometry?.points;
      assert.ok(Array.isArray(points) && points.length >= 2, `${engineId}: lathe profile`);
      assert.ok(points[0].y < points[points.length - 1].y, `${engineId}: profile ascends in y`);
      assert.ok(points[0].x > points[points.length - 1].x, `${engineId}: wide exit sits at y = 0`);
      assert.equal(engine.mesh.material.side, THREE.DoubleSide, `${engineId}: bell material is DoubleSide`);
    }

    // 3b. Landing legs: stowed UP along +Z (not hanging through the pad), deployed past horizontal.
    updateArticulation(rig, { legDeployFraction: 0 });
    const shells = [];
    const walk = (node) => {
      if (!node) return;
      if (node.name === 'leg-fairing') shells.push(node);
      for (const child of node.children ?? []) walk(child);
    };
    walk(rig.group);
    assert.equal(shells.length, 4, 'four leg fairing shells');
    for (const shell of shells) {
      assert.equal(shell.position.z, 0, 'leg shell starts at the hinge');
      assert.equal(shell.rotation.y, 0, 'leg shell is not flipped to hang downward');
    }
    for (const leg of rig.legs) {
      assert.ok(leg.footpad.position.z > 0, 'stowed footpad sits above the hinge (+Z)');
      assert.ok(Math.cos(leg.pivot.rotation.y) * leg.legLength > 0, 'stowed leg points up');
    }

    updateArticulation(rig, { legDeployFraction: 1 });
    for (const leg of rig.legs) {
      const theta = leg.pivot.rotation.y;
      assert.ok(theta < -Math.PI / 2, 'deployed leg swings past horizontal');
      // The azimuth frame points local +X inboard, so outboard travel is -sin(theta) * L.
      assert.ok(-Math.sin(theta) * leg.legLength > 0.5 * leg.legLength, 'tip travels outboard (+X)');
      assert.ok(Math.cos(theta) * leg.legLength < 0, 'tip travels downward (-Z)');
      assert.ok(leg.footpad.position.z > 0, 'footpad extends to the leg tip');
    }

    // 3c. Grid fins: hollow 4-bar perimeter frame with open lattice cells (no solid center slab).
    assert.equal(rig.gridFins.size, 4);
    for (const [partId, fin] of rig.gridFins) {
      assert.equal(fin.mesh.name, 'grid-fin-frame');
      assert.ok(!fin.mesh.isMesh, `${partId}: frame is a group, not a solid slab`);
      assert.ok(fin.mesh.position.x > 0, `${partId}: frame projects outboard`);
      const bars = (fin.mesh.children ?? []).filter((child) => child.name === 'grid-fin-frame-bar');
      const ribs = (fin.mesh.children ?? []).filter((child) => child.name === 'grid-fin-rib');
      assert.ok(bars.length >= 4, `${partId}: hollow 4-bar perimeter`);
      assert.ok(ribs.length >= 6, `${partId}: open waffle lattice`);
    }
  } finally {
    rig.dispose();
  }

  // 3d. Sun light is near the origin (valid shadow frustum) and the pad disc is below y = 0.
  const engine = createRenderEngine({
    THREE,
    canvas: {},
    quality: 'low',
    ephemeris: createEphemeris(),
    sites: SITES,
  });
  try {
    const rig2 = createScenario('pad-ready', { data: DATA, sites: SITES });
    engine.setFocusBody(rig2.body.id);
    engine.sync(rig2.sim, rig2.session);
    const light = engine.earthSky.sunLight;
    const magnitude = Math.hypot(light.position.x, light.position.y, light.position.z);
    assert.ok(magnitude > 0 && magnitude <= 500, `sun light stays near the origin (${magnitude} m)`);
    assert.ok(engine.earthSky.pad.position.y < 0, `pad marker is below the launch complex (${engine.earthSky.pad.position.y})`);
    assert.ok(engine.earthSky.hemisphere, 'hemisphere fill light exists');
    assert.ok(engine.earthSky.hemisphere.intensity >= 0.8, 'hemisphere fill is bright enough for 3D contrast');
  } finally {
    engine.dispose();
  }
});
