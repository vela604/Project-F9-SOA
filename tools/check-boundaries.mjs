#!/usr/bin/env node
// Enforces the import direction of Plan §4.1 / §4.10.
// Usage: node tools/check-boundaries.mjs [--root DIR]
//
//   math -> frames -> world -> parts -> vehicle -> sim -> sensors -> gnc -> prism
//
// A core layer may import itself, the layers before it, config and data.
// gnc is narrower: gnc, sensors, math, config and sim/bus.js only.
// render and ui sit outside the core; no core file may import them.
// Core files may not import packages or URLs (e.g. Three.js). Only *-node.js files may
// import node: builtins. Only direct imports are checked; "read-only" use of sim by
// render and ui cannot be verified from imports.

import { readFileSync } from 'node:fs';
import path from 'node:path';
import { REPO_ROOT, argValue, isMain, listFiles, relPosix } from './lib/files.mjs';
import { tokenize } from './lib/js-lex.mjs';

const ORDER = ['math', 'frames', 'world', 'parts', 'vehicle', 'sim', 'sensors', 'gnc', 'prism'];
const SHARED = ['config', 'data'];
const VIEW = ['render', 'ui'];
const VIEW_BASE = [...SHARED, 'math', 'frames', 'world', 'parts', 'vehicle', 'sim'];

/** layer -> layers it may import in full. */
export const ALLOWED = Object.freeze({
  config: ['config'],
  data: ['data'],
  ...Object.fromEntries(ORDER.map((layer, i) => [layer, [...SHARED, ...ORDER.slice(0, i + 1)]])),
  gnc: ['gnc', 'sensors', 'math', 'config'],
  view: [...VIEW_BASE, 'view'],
  render: [...VIEW_BASE, 'view', 'render'],
  ui: [...VIEW_BASE, 'view', ...VIEW],
});

/** layer -> single files (under src/) it may import in addition. */
export const ALLOWED_FILES = Object.freeze({ gnc: ['sim/bus.js'] });

/** Imports found in `source`: [{ specifier: string|null, line }]; null = not a literal. */
export function findImports(source) {
  const tokens = tokenize(source);
  const imports = [];
  const isText = (t) => t?.type === 'str' || (t?.type === 'template' && !t.hasSubstitution);

  // Index of the specifier in "... from 'x'", searching from `start`; -1 if none.
  const afterFrom = (start) => {
    for (let j = start; j < tokens.length; j += 1) {
      const t = tokens[j];
      if (t.value === 'from' && tokens[j + 1]?.type === 'str') return j + 1;
      if (t.type === 'punct' && (t.value === ';' || t.value === '=' || t.value === '(')) return -1;
      if (t.type === 'ident' && (t.value === 'import' || t.value === 'export')) return -1;
    }
    return -1;
  };

  tokens.forEach((token, i) => {
    if (token.type !== 'ident' || (token.value !== 'import' && token.value !== 'export')) return;
    if (['.', '?.'].includes(tokens[i - 1]?.value)) return; // property access
    const next = tokens[i + 1];
    let at = -1;

    if (token.value === 'import') {
      if (next?.value === '.' || next?.value === ':') return; // import.meta, object key
      if (next?.value === '(') {
        const arg = tokens[i + 2];
        const literal = isText(arg) && [')', ','].includes(tokens[i + 3]?.value);
        imports.push({ specifier: literal ? arg.value : null, line: token.line });
        return;
      }
      at = next?.type === 'str' ? i + 1 : afterFrom(i + 1);
    } else if (next?.value === '*' || next?.value === '{') {
      at = afterFrom(i + 1);
    }
    if (at !== -1) imports.push({ specifier: tokens[at].value, line: token.line });
  });
  return imports;
}

/** Reason the import is forbidden, or null. `rel` is the importing file, relative to src/. */
export function violation(rel, specifier) {
  const layer = rel.split('/')[0];
  const isView = VIEW.includes(layer);

  if (specifier === null) {
    return isView ? null : 'core import() must use a literal path so it can be checked';
  }
  if (specifier.startsWith('node:')) {
    if (rel.endsWith('-node.js')) return null;
    return `only *-node.js files may import Node builtins (${specifier})`;
  }
  if (specifier.startsWith('/')) return `use a relative path, not ${specifier}`;
  if (!specifier.startsWith('.')) {
    return isView ? null : `core may not import external module "${specifier}"`;
  }
  const target = path.posix.join(path.posix.dirname(rel), specifier);
  if (target === '..' || target.startsWith('../')) return `import leaves src/ (${specifier})`;
  const targetLayer = target.split('/')[0];
  if (ALLOWED[layer].includes(targetLayer)) return null;
  if (ALLOWED_FILES[layer]?.includes(target)) return null;
  return `${layer} may not import ${targetLayer} (${specifier})`;
}

/** Scan a repo. Returns { scanned, problems: [{ file, line, text }] }. */
export function checkBoundaries(root = REPO_ROOT) {
  const src = path.join(root, 'src');
  const files = listFiles(src, ['.js', '.mjs']);
  const problems = [];

  for (const file of files) {
    const rel = relPosix(src, file);
    const report = (line, text) => problems.push({ file: `src/${rel}`, line, text });
    const layer = rel.split('/')[0];
    if (!rel.includes('/') || !Object.hasOwn(ALLOWED, layer)) {
      report(1, 'file is not inside a known src/ layer (Plan §4.1)');
      continue;
    }
    let imports;
    try {
      imports = findImports(readFileSync(file, 'utf8'));
    } catch (error) {
      report(1, `cannot scan: ${error.message}`);
      continue;
    }
    for (const { specifier, line } of imports) {
      const reason = violation(rel, specifier);
      if (reason) report(line, reason);
    }
  }
  return { scanned: files.length, problems };
}

if (isMain(import.meta.url)) {
  const root = path.resolve(argValue(process.argv, 'root', REPO_ROOT));
  const { scanned, problems } = checkBoundaries(root);
  for (const p of problems) console.error(`${p.file}:${p.line}  ${p.text}`);
  if (scanned === 0) console.error(`check-boundaries: no files found under ${root}/src`);
  const failed = problems.length > 0 || scanned === 0;
  console.log(`check-boundaries: ${failed ? 'FAIL' : 'OK'} (${scanned} files, ${problems.length} problems)`);
  process.exitCode = failed ? 1 : 0;
}
