#!/usr/bin/env node
// Static file server for local development (Node builtins only).
// Usage: node tools/serve.mjs [--port N] [--host ADDR] [--root DIR]

import { createReadStream } from 'node:fs';
import { realpath, stat } from 'node:fs/promises';
import { createServer, STATUS_CODES } from 'node:http';
import path from 'node:path';
import { DEFAULTS } from '../src/config/constants.js';
import { REPO_ROOT, argValue, isMain } from './lib/files.mjs';

const MIME = Object.freeze({
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.wasm': 'application/wasm',
});
const FALLBACK_MIME = 'application/octet-stream';

class HttpError extends Error {
  constructor(status) {
    super(STATUS_CODES[status]);
    this.status = status;
  }
}

function isInside(root, target) {
  const rel = path.relative(root, target);
  return rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

/** Dot files and folders (.git, .env, ...) are never served. */
function isHidden(root, target) {
  return path.relative(root, target).split(path.sep).some((part) => part.startsWith('.'));
}

/** Real path and stats of `target`, refusing anything outside `root` or hidden. */
async function lookup(root, target) {
  let real;
  try {
    real = await realpath(target);
  } catch {
    throw new HttpError(404);
  }
  if (!isInside(root, real) || isHidden(root, real)) throw new HttpError(403);
  return { file: real, info: await stat(real) };
}

/** Request URL -> { file, info } or { redirect }. */
async function resolveRequest(root, url) {
  const [rawPath, ...query] = url.split('?');
  let pathname;
  try {
    pathname = decodeURIComponent(rawPath);
  } catch {
    throw new HttpError(400);
  }
  if (!pathname.startsWith('/') || pathname.includes('\0')) throw new HttpError(400);

  const target = path.resolve(root, `.${pathname}`);
  if (!isInside(root, target) || isHidden(root, target)) throw new HttpError(403);

  let found = await lookup(root, target);
  if (found.info.isDirectory()) {
    if (!pathname.endsWith('/')) {
      // A trailing slash keeps relative imports working. One leading slash only, so the
      // redirect can never point at another host.
      const suffix = query.length > 0 ? `?${query.join('?')}` : '';
      return { redirect: `/${rawPath.replace(/^\/+/, '')}/${suffix}` };
    }
    found = await lookup(root, path.join(found.file, 'index.html'));
  }
  if (!found.info.isFile()) throw new HttpError(404);
  return found;
}

function sendStatus(res, status, headers = {}) {
  const body = `${status} ${STATUS_CODES[status]}\n`;
  res.writeHead(status, {
    'Content-Type': MIME['.txt'],
    'Content-Length': Buffer.byteLength(body),
    ...headers,
  });
  res.end(body);
}

/** An http.Server serving `root`. The caller calls listen(). */
export async function createStaticServer(root = REPO_ROOT) {
  const realRoot = await realpath(root);

  return createServer(async (req, res) => {
    try {
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        sendStatus(res, 405, { Allow: 'GET, HEAD' });
        return;
      }
      const found = await resolveRequest(realRoot, req.url);
      if (found.redirect) {
        sendStatus(res, 301, { Location: found.redirect });
        return;
      }
      res.writeHead(200, {
        'Content-Type': MIME[path.extname(found.file).toLowerCase()] ?? FALLBACK_MIME,
        'Content-Length': found.info.size,
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
      });
      if (req.method === 'HEAD') {
        res.end();
        return;
      }
      createReadStream(found.file)
        .on('error', () => res.destroy())
        .pipe(res);
    } catch (error) {
      sendStatus(res, error instanceof HttpError ? error.status : 500);
    }
  });
}

if (isMain(import.meta.url)) {
  const port = Number(argValue(process.argv, 'port', DEFAULTS.devServer.port));
  const host = argValue(process.argv, 'host', DEFAULTS.devServer.host);
  const root = path.resolve(argValue(process.argv, 'root', REPO_ROOT));

  const server = await createStaticServer(root);
  server.on('error', (error) => {
    console.error(`serve: ${error.message}`);
    process.exitCode = 1;
  });
  server.listen(port, host, () => {
    console.log(`serving ${root} at http://${host}:${server.address().port}/  (Ctrl+C to stop)`);
  });
}
