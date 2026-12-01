// Headless loader for data/sites.json (Node only: tests, tools, headless runs).
// The browser build fetches the same file and calls createSitesRegistry on the parsed JSON.

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createSitesRegistry } from './sites.js';

export const SITES_FILE = fileURLToPath(new URL('../../data/sites.json', import.meta.url));

/** Read, parse and validate data/sites.json (or `file`). */
export function loadSitesRegistryNode(file = SITES_FILE) {
  return createSitesRegistry(JSON.parse(readFileSync(file, 'utf8')));
}
