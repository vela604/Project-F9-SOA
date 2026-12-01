#!/usr/bin/env node
// Tiny test runner, no dependencies.
// Usage: node tests/run.mjs [filter] [--dir DIR]
// Runs every *.test.mjs under DIR (default: this folder). `filter` matches file paths.
// Exit code 1 if a test fails, a file fails to load, or no test is found.

import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { argValue, listFiles, relPosix } from '../tools/lib/files.mjs';
import { registry, setCurrentFile } from './harness.mjs';

const TIMEOUT_MS = 30_000;

// Stays 1 unless the run completes: a promise that never settles must not look green.
process.exitCode = 1;

const args = process.argv.slice(2);
const dir = path.resolve(argValue(args, 'dir', path.dirname(fileURLToPath(import.meta.url))));
const filter = args.find((a, i) => !a.startsWith('--') && args[i - 1] !== '--dir');

const files = listFiles(dir, ['.mjs'])
  .filter((f) => f.endsWith('.test.mjs'))
  .filter((f) => !filter || relPosix(dir, f).includes(filter));

const failures = [];
for (const file of files) {
  const rel = relPosix(dir, file);
  setCurrentFile(rel);
  try {
    await import(pathToFileURL(file).href);
  } catch (error) {
    failures.push({ label: `${rel} (failed to load)`, error });
  }
}

async function withTimeout(fn) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`timed out after ${TIMEOUT_MS} ms`)), TIMEOUT_MS);
  });
  try {
    await Promise.race([fn(), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

let passed = 0;
for (const { file, name, fn } of registry) {
  try {
    await withTimeout(fn);
    passed += 1;
    console.log(`  ok    ${file} > ${name}`);
  } catch (error) {
    failures.push({ label: `${file} > ${name}`, error });
    console.log(`  FAIL  ${file} > ${name}`);
  }
}

for (const { label, error } of failures) {
  console.error(`\n--- ${label}\n${error?.stack ?? error}`);
}
if (registry.length === 0) console.error(`no tests found in ${dir}`);

const ok = failures.length === 0 && registry.length > 0;
const summary = `\n${ok ? 'PASS' : 'FAIL'}: ${passed}/${registry.length} tests passed, ${failures.length} failure(s), ${files.length} file(s)\n`;
// Exit explicitly (after flushing) so a leaked handle cannot hang the run.
process.stdout.write(summary, () => process.exit(ok ? 0 : 1));
