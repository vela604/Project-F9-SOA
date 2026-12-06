// Export helpers (S19, Plan §9.2): recorder CSV, layout JSON and fleet JSON as text, plus one small
// DOM download helper. Builders are pure so a test (or a server) can produce the same file.

import { recorderToCsv } from '../sim/recorder.js';

/** A safe file name: letters, digits, dot, dash and underscore only. */
export function safeFilename(name, fallback = 'export') {
  const cleaned = String(name ?? '')
    .trim()
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return cleaned.length > 0 ? cleaned : fallback;
}

/** Deterministic JSON text (2-space indent). */
export function jsonText(value, space = 2) {
  return JSON.stringify(value, null, space);
}

/** Recorder CSV text (delegates to the S12 exporter so header order stays identical). */
export function recorderCsv(recorder) {
  return recorderToCsv(recorder);
}

/** Layout JSON text from an S18 layout store. */
export function layoutText(layout) {
  if (!layout || typeof layout.exportJSON !== 'function') throw new TypeError('layoutText: needs a layout');
  return layout.exportJSON();
}

/**
 * Browser download of a text file. The only DOM-touching function in the UI models; it throws in a
 * headless context instead of silently doing nothing.
 */
export function downloadText(filename, text, { documentRef = globalThis.document } = {}) {
  if (!documentRef || typeof documentRef.createElement !== 'function' || typeof URL?.createObjectURL !== 'function') {
    throw new Error('downloadText: no browser document is available');
  }
  const blob = new Blob([text], { type: 'text/plain;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const anchor = documentRef.createElement('a');
  anchor.href = url;
  anchor.download = safeFilename(filename);
  anchor.rel = 'noopener';
  documentRef.body.append(anchor);
  anchor.click();
  anchor.remove();
  URL.revokeObjectURL(url);
  return anchor.download;
}
