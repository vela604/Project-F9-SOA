import { symlinkSync } from 'node:fs';
import { request } from 'node:http';
import path from 'node:path';
import { createStaticServer } from '../../tools/serve.mjs';
import { assert, test } from '../harness.mjs';
import { withTempDir } from '../helpers.mjs';

// Raw request: fetch() would normalise "..", hiding what is being tested.
function get(port, url, method = 'GET') {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, path: url, method, agent: false }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => (body += chunk));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
    });
    req.on('error', reject);
    req.end();
  });
}

const FILES = {
  'secret.txt': 'outside the root',
  'site/index.html': '<h1>home</h1>',
  'site/src/a.js': 'export const a = 1;\n',
  'site/src/data.json': '{"x":1}',
  'site/sub/index.html': 'sub page',
  'site/with space.txt': 'spaced',
  'site/.env': 'TOKEN=x',
  'site/.git/config': 'x',
};

async function withServer(fn) {
  await withTempDir(FILES, async (dir) => {
    const server = await createStaticServer(path.join(dir, 'site'));
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      await fn(server.address().port, dir);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
}

test('serves files with the right content type', () =>
  withServer(async (port) => {
    const js = await get(port, '/src/a.js?v=1');
    assert.equal(js.status, 200);
    assert.equal(js.body, FILES['site/src/a.js']);
    assert.match(js.headers['content-type'], /^text\/javascript/);
    assert.equal(js.headers['cache-control'], 'no-store');
    assert.match((await get(port, '/src/data.json')).headers['content-type'], /^application\/json/);
    assert.equal((await get(port, '/with%20space.txt')).body, 'spaced');
  }));

test('serves index.html for folders and redirects to a trailing slash', () =>
  withServer(async (port) => {
    assert.equal((await get(port, '/')).body, '<h1>home</h1>');
    assert.equal((await get(port, '/sub/')).body, 'sub page');
    const redirect = await get(port, '/sub?q=1');
    assert.equal(redirect.status, 301);
    assert.equal(redirect.headers.location, '/sub/?q=1');
    assert.equal((await get(port, '//sub')).headers.location, '/sub/');
    assert.equal((await get(port, '/src/')).status, 404); // no listing
  }));

test('HEAD sends headers only; other methods are refused', () =>
  withServer(async (port) => {
    const head = await get(port, '/src/a.js', 'HEAD');
    assert.equal(head.status, 200);
    assert.equal(head.body, '');
    assert.equal(Number(head.headers['content-length']), FILES['site/src/a.js'].length);
    const post = await get(port, '/', 'POST');
    assert.equal(post.status, 405);
    assert.equal(post.headers.allow, 'GET, HEAD');
  }));

test('never serves anything outside the root or hidden', () =>
  withServer(async (port) => {
    for (const url of ['/../secret.txt', '/%2e%2e/secret.txt', '/%2e%2e%2fsecret.txt',
      '/src/..%2f..%2fsecret.txt', '/.env', '/.git/config', '/%2egit/config']) {
      const res = await get(port, url);
      assert.equal(res.status, 403, url);
      assert.doesNotMatch(res.body, /outside|TOKEN/);
    }
  }));

test('a symlink pointing outside the root is refused', () =>
  withServer(async (port, dir) => {
    try {
      symlinkSync(path.join(dir, 'secret.txt'), path.join(dir, 'site', 'link.txt'));
    } catch (error) {
      if (error.code === 'EPERM') return; // file system without symlink support
      throw error;
    }
    assert.equal((await get(port, '/link.txt')).status, 403);
  }));

test('bad requests get 400 or 404 and the server keeps running', () =>
  withServer(async (port) => {
    assert.equal((await get(port, '/%zz')).status, 400);
    assert.equal((await get(port, '/a%00b')).status, 400);
    assert.equal((await get(port, '/missing.js')).status, 404);
    assert.equal((await get(port, '/')).status, 200);
  }));
