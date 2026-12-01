// Shared file helpers for the repo tools (Node builtins only).

import { existsSync, readdirSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

/** All files under `dir` whose extension is in `extensions`, sorted. Skips dot entries. */
export function listFiles(dir, extensions) {
  if (!existsSync(dir)) return [];
  const found = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith('.') || entry.name === 'node_modules') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) found.push(...listFiles(full, extensions));
    else if (extensions.includes(path.extname(entry.name))) found.push(full);
  }
  return found.sort();
}

/** Repo-relative path with forward slashes. */
export function relPosix(root, file) {
  return path.relative(root, file).split(path.sep).join('/');
}

/** True when the module with this `import.meta.url` is the script Node was started with. */
export function isMain(moduleUrl) {
  if (!process.argv[1]) return false;
  return pathToFileURL(realpathSync(process.argv[1])).href === moduleUrl;
}

/** Value following `--name` on the command line, or `fallback`. Throws if the value is missing. */
export function argValue(argv, name, fallback) {
  const at = argv.indexOf(`--${name}`);
  if (at === -1) return fallback;
  const value = argv[at + 1];
  if (value === undefined || value.startsWith('--')) throw new Error(`--${name} needs a value`);
  return value;
}
