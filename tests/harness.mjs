// Test registry. A test file does:
//   import { test, assert } from '../harness.mjs';
//   test('what it proves', () => { assert.equal(1 + 1, 2); });   // async is fine

import assert from 'node:assert/strict';

export { assert };

export const registry = [];
let currentFile = '';

export function setCurrentFile(file) {
  currentFile = file;
}

export function test(name, fn) {
  registry.push({ file: currentFile, name, fn });
}
