// Shared test helpers: throwaway folders, running a repo script, loading constants variants.

import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { REPO_ROOT } from '../tools/lib/files.mjs';

export { REPO_ROOT };

/** Create a temp folder holding `files` ({ relPath: content }), run fn(dir), then delete it. */
export async function withTempDir(files, fn) {
  const dir = mkdtempSync(path.join(tmpdir(), 'f9-test-'));
  try {
    for (const [rel, content] of Object.entries(files)) {
      const full = path.join(dir, rel);
      mkdirSync(path.dirname(full), { recursive: true });
      writeFileSync(full, content);
    }
    return await fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export function runScript(script, args = []) {
  return spawnSync(process.execPath, [path.join(REPO_ROOT, script), ...args], { encoding: 'utf8' });
}

/** Import a copy of constants.js with other primary values. Nothing on disk changes. */
export function importConstants(overrides) {
  let source = readFileSync(path.join(REPO_ROOT, 'src/config/constants.js'), 'utf8');
  for (const [name, value] of Object.entries(overrides)) {
    const line = new RegExp(`^export const ${name} = [^;]+;`, 'm');
    if (!line.test(source)) throw new Error(`no primary constant ${name}`);
    source = source.replace(line, `export const ${name} = ${value};`);
  }
  return import(`data:text/javascript,${encodeURIComponent(source)}`);
}
