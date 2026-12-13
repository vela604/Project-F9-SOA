#!/usr/bin/env node
/**
 * Gemini bridge sync — rebuilds the read-only snapshot described in
 * `GEMINI_OPENCODE_SYMBIOSIS.md` §10.
 *
 * NOTE: This script was reconstructed after the workstation reset. The
 * original was not part of the mirrored snapshot (`scripts/` is intentionally
 * outside the mirror include list). This implementation follows the protocol
 * contract: flat UTF-8 mirror, MANIFEST with sha256, protocol copy, duplicate
 * Gemini-reply pruning, and secret/binary/build-output exclusion.
 *
 * Usage:
 *   node scripts/gemini_bridge_sync.mjs
 *   node scripts/gemini_bridge_sync.mjs --dry-run
 *   node scripts/gemini_bridge_sync.mjs --bridge "G:\My Drive\Project-F9-SOA_Gemini_Bridge"
 *   node scripts/gemini_bridge_sync.mjs --repo-stamp "project-z@f90c715+S12"
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..');
const DEFAULT_BRIDGE = 'G:\\My Drive\\Project-F9-SOA_Gemini_Bridge';
const MIRROR_DIR = 'mirror_code';
const MANIFEST = 'MANIFEST.txt';
const PROTOCOL = 'GEMINI_OPENCODE_SYMBIOSIS.md';
const REPLY_GLOB = /^GEMINI_TO_OPENCODE.*\.md$/i;

// M1-FIX-1: `web/` is mirrored too, so Gemini can audit every HTML entry point line by line.
// `web/sim-full.html` → `web__sim-full.html.txt`, etc.
const INCLUDE_DIRS = ['src', 'data', 'tests', 'tools', 'web'];
const INCLUDE_FILES = ['package.json', 'README.md'];
const PNI_DIR = 'PnI';

const EXCLUDED_DIRS = new Set([
  '.git', '.hg', '.svn', 'node_modules', 'dist', 'build', 'out', 'coverage',
  '.cache', '.next', '.nuxt', '.output', '.turbo', '.parcel-cache', '.venv',
  'venv', '__pycache__', '.idea', '.vscode',
]);

const EXCLUDED_FILES = new Set([
  'package-lock.json', 'npm-shrinkwrap.json', 'yarn.lock', 'pnpm-lock.yaml',
  'bun.lockb', '.DS_Store', 'Thumbs.db', 'desktop.ini',
]);

const EXCLUDED_EXT = new Set([
  '.map', '.log', '.tmp', '.temp', '.lock', '.zip', '.tar', '.gz', '.tgz',
  '.7z', '.rar', '.exe', '.dll', '.so', '.dylib', '.bin', '.png', '.jpg',
  '.jpeg', '.gif', '.webp', '.ico', '.bmp', '.tiff', '.pdf', '.mp3', '.mp4',
  '.mov', '.avi', '.wav', '.woff', '.woff2', '.ttf', '.otf', '.eot', '.db',
  '.sqlite', '.sqlite3', '.class', '.jar', '.wasm',
]);

// High-confidence secret material only; do not flag ordinary prose.
const SECRET_CONTENT = [
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/,
  /\bgh[pousr]_[A-Za-z0-9]{20,}\b/,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/,
  /\bsk-[A-Za-z0-9]{20,}\b/,
  /\bAIza[0-9A-Za-z_-]{35}\b/,
  /-----BEGIN (?:OPENSSH|RSA|DSA|EC) PRIVATE KEY-----/,
];

const SECRET_NAME = /(?:^|[._-])(?:env|secret|secrets|credential|credentials|token|tokens|apikey|api-key|private-key|id_rsa|id_dsa|id_ecdsa|id_ed25519)(?:[._-]|$)/i;
const MAX_BYTES = 2 * 1024 * 1024;

function fail(message) {
  console.error(`bridge:sync: ${message}`);
  process.exitCode = 1;
}

function parseArgs(argv) {
  const opts = {
    bridge: process.env.GEMINI_BRIDGE || DEFAULT_BRIDGE,
    dryRun: false,
    help: false,
    repoStamp: '',
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--bridge') {
      opts.bridge = argv[++i];
    } else if (arg.startsWith('--bridge=')) {
      opts.bridge = arg.slice('--bridge='.length);
    } else if (arg === '--repo-stamp') {
      opts.repoStamp = argv[++i];
    } else if (arg.startsWith('--repo-stamp=')) {
      opts.repoStamp = arg.slice('--repo-stamp='.length);
    } else if (arg === '--dry-run' || arg === '--dry') {
      opts.dryRun = true;
    } else if (arg === '--help' || arg === '-h') {
      opts.help = true;
    } else {
      throw new Error(`unknown argument "${arg}" (try --help)`);
    }
  }

  if (!opts.bridge) throw new Error('bridge path is empty');
  return opts;
}

function usage() {
  console.log(`Usage: node scripts/gemini_bridge_sync.mjs [options]

  --bridge <path>     bridge folder (default: $GEMINI_BRIDGE or
                      "${DEFAULT_BRIDGE}")
  --dry-run           scan and report only; do not write or delete
  --repo-stamp <s>    override the "repo:" line in MANIFEST.txt
  --help, -h          show this help

Mirrors src/, data/, tests/, tools/, web/, package.json, README.md and
PnI/*.md into mirror_code/ as flat UTF-8 .txt files, writes MANIFEST.txt,
copies the protocol and prunes older GEMINI_TO_OPENCODE*.md replies.`);
}

function toPosix(rel) {
  return rel.split(path.sep).join('/');
}

function mirrorName(rel) {
  return `${rel.split('/').join('__')}.txt`;
}

function sha256(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

function looksBinary(buffer) {
  const limit = Math.min(buffer.length, 8192);
  for (let i = 0; i < limit; i += 1) {
    if (buffer[i] === 0) return true;
  }
  return false;
}

function secretHit(text) {
  for (const pattern of SECRET_CONTENT) {
    if (pattern.test(text)) return true;
  }
  return false;
}

function skipReason(rel, abs, stat) {
  const base = path.basename(rel);
  const lower = base.toLowerCase();
  const ext = path.extname(lower);

  if (stat.size > MAX_BYTES) return `larger than ${MAX_BYTES} bytes`;
  if (EXCLUDED_FILES.has(lower)) return 'lockfile/tool artifact';
  if (EXCLUDED_EXT.has(ext)) return `excluded extension ${ext}`;
  if (SECRET_NAME.test(base)) return 'secret-looking filename';

  const fd = fs.openSync(abs, 'r');
  let buffer;
  try {
    buffer = Buffer.alloc(Math.min(stat.size, 8192));
    fs.readSync(fd, buffer, 0, buffer.length, 0);
  } finally {
    fs.closeSync(fd);
  }
  if (looksBinary(buffer)) return 'binary content';

  const text = fs.readFileSync(abs, 'utf8');
  if (secretHit(text)) return 'secret-looking content';
  return '';
}

function walk(absDir, relDir, out, skipped) {
  let entries;
  try {
    entries = fs.readdirSync(absDir, { withFileTypes: true });
  } catch (error) {
    skipped.push({ rel: relDir, reason: `unreadable directory (${error.code})` });
    return;
  }

  entries.sort((a, b) => a.name.localeCompare(b.name, 'en', { sensitivity: 'base' }));

  for (const entry of entries) {
    const abs = path.join(absDir, entry.name);
    const rel = relDir ? `${relDir}/${entry.name}` : entry.name;

    if (entry.isDirectory()) {
      if (EXCLUDED_DIRS.has(entry.name)) {
        skipped.push({ rel, reason: 'excluded directory' });
        continue;
      }
      if (relDir === PNI_DIR && entry.name !== 'tools') {
        // Only Markdown files under PnI/ are mirrored; PnI/tools is not.
        walk(abs, rel, out, skipped);
      } else if (relDir === PNI_DIR) {
        skipped.push({ rel, reason: 'PnI/tools is not mirrored' });
      } else {
        walk(abs, rel, out, skipped);
      }
      continue;
    }

    if (!entry.isFile()) continue;

    if (relDir === PNI_DIR && path.extname(entry.name).toLowerCase() !== '.md') {
      skipped.push({ rel, reason: 'PnI non-Markdown file' });
      continue;
    }

    let stat;
    try {
      stat = fs.statSync(abs);
    } catch (error) {
      skipped.push({ rel, reason: `unreadable (${error.code})` });
      continue;
    }

    const reason = skipReason(rel, abs, stat);
    if (reason) {
      skipped.push({ rel, reason });
      continue;
    }

    out.push({ rel: toPosix(rel), abs, bytes: stat.size });
  }
}

function collect() {
  const files = [];
  const skipped = [];

  for (const dir of INCLUDE_DIRS) {
    const abs = path.join(REPO_ROOT, dir);
    if (!fs.existsSync(abs)) {
      skipped.push({ rel: dir, reason: 'missing include directory' });
      continue;
    }
    walk(abs, dir, files, skipped);
  }

  for (const file of INCLUDE_FILES) {
    const abs = path.join(REPO_ROOT, file);
    if (!fs.existsSync(abs)) {
      skipped.push({ rel: file, reason: 'missing include file' });
      continue;
    }
    const stat = fs.statSync(abs);
    const reason = skipReason(file, abs, stat);
    if (reason) skipped.push({ rel: file, reason });
    else files.push({ rel: file, abs, bytes: stat.size });
  }

  const pni = path.join(REPO_ROOT, PNI_DIR);
  if (fs.existsSync(pni)) {
    walk(pni, PNI_DIR, files, skipped);
  } else {
    skipped.push({ rel: PNI_DIR, reason: 'missing PnI directory' });
  }

  files.sort((a, b) => {
    const ka = a.rel.toLowerCase();
    const kb = b.rel.toLowerCase();
    if (ka < kb) return -1;
    if (ka > kb) return 1;
    return a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0;
  });

  return { files, skipped };
}

function detectRepoStamp(opts, previous) {
  if (opts.repoStamp) return opts.repoStamp;

  const gitDir = path.join(REPO_ROOT, '.git');
  try {
    const head = fs.readFileSync(path.join(gitDir, 'HEAD'), 'utf8').trim();
    if (head.startsWith('ref: ')) {
      const ref = head.slice('ref: '.length);
      const branch = ref.replace(/^refs\/heads\//, '');
      let sha = '';
      try {
        sha = fs.readFileSync(path.join(gitDir, ref), 'utf8').trim();
      } catch {
        sha = '';
      }
      return `${branch}@${sha ? sha.slice(0, 7) : 'unknown'}`;
    }
    return `detached@${head.slice(0, 7)}`;
  } catch {
    return previous || 'working-tree';
  }
}

function previousRepoLine(manifestPath) {
  try {
    const text = fs.readFileSync(manifestPath, 'utf8');
    const match = text.match(/^# repo:\s*(.+)$/m);
    return match ? match[1].trim() : '';
  } catch {
    return '';
  }
}

function existingMirrorFiles(mirrorDir) {
  try {
    return fs
      .readdirSync(mirrorDir, { withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.endsWith('.txt') && entry.name !== MANIFEST)
      .map((entry) => entry.name);
  } catch {
    return [];
  }
}

function newestReplies(bridgeDir) {
  return fs
    .readdirSync(bridgeDir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && REPLY_GLOB.test(entry.name))
    .map((entry) => {
      const abs = path.join(bridgeDir, entry.name);
      return { name: entry.name, abs, mtimeMs: fs.statSync(abs).mtimeMs };
    })
    .sort((a, b) => b.mtimeMs - a.mtimeMs);
}

function run() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    usage();
    return;
  }

  const bridgeDir = path.resolve(opts.bridge);
  const mirrorDir = path.join(bridgeDir, MIRROR_DIR);
  const manifestPath = path.join(mirrorDir, MANIFEST);

  if (!fs.existsSync(bridgeDir)) {
    if (opts.dryRun) {
      fail(`bridge folder does not exist: ${bridgeDir}`);
      return;
    }
    fs.mkdirSync(bridgeDir, { recursive: true });
  }

  const { files, skipped } = collect();
  const previousRepo = previousRepoLine(manifestPath);
  const repoStamp = detectRepoStamp(opts, previousRepo);

  if (!opts.dryRun) fs.mkdirSync(mirrorDir, { recursive: true });

  const expected = new Set(files.map((file) => mirrorName(file.rel)));
  const written = [];
  const skippedWrites = [];

  for (const file of files) {
    const name = mirrorName(file.rel);
    const target = path.join(mirrorDir, name);
    try {
      const buffer = fs.readFileSync(file.abs);
      const digest = sha256(buffer);
      if (!opts.dryRun) {
        fs.writeFileSync(target, buffer);
      }
      written.push({
        name,
        rel: file.rel,
        bytes: buffer.length,
        sha: digest,
      });
    } catch (error) {
      skippedWrites.push({ rel: file.rel, reason: `read/write failed (${error.code})` });
    }
  }

  const stale = existingMirrorFiles(mirrorDir).filter((name) => !expected.has(name));
  if (!opts.dryRun) {
    for (const name of stale) {
      try {
        fs.unlinkSync(path.join(mirrorDir, name));
      } catch {
        // A stale mirror file that cannot be removed is reported below.
      }
    }
  }

  if (!opts.dryRun) {
    const lines = [
      '# Project-F9-SOA Gemini bridge mirror',
      `# repo: ${repoStamp}`,
      `# generated-utc: ${new Date().toISOString()}`,
      `# files: ${written.length}`,
      '# columns: mirrored_name<TAB>source_path<TAB>bytes<TAB>sha256',
      ...written.map((item) => `${item.name}\t${item.rel}\t${item.bytes}\t${item.sha}`),
      '',
    ];
    fs.writeFileSync(manifestPath, lines.join('\n'), 'utf8');
  }

  const protocolSrc = path.join(REPO_ROOT, PROTOCOL);
  const protocolDst = path.join(bridgeDir, PROTOCOL);
  let protocolState = 'missing in repo';
  if (fs.existsSync(protocolSrc)) {
    const src = fs.readFileSync(protocolSrc);
    let same = false;
    try {
      same = fs.readFileSync(protocolDst).equals(src);
    } catch {
      same = false;
    }
    if (same) {
      protocolState = 'unchanged';
    } else {
      protocolState = opts.dryRun ? 'would update' : 'updated';
      if (!opts.dryRun) fs.writeFileSync(protocolDst, src);
    }
  }

  let replies = [];
  try {
    replies = newestReplies(bridgeDir);
  } catch (error) {
    skippedWrites.push({ rel: 'GEMINI_TO_OPENCODE*.md', reason: `scan failed (${error.code})` });
  }
  const kept = replies[0] || null;
  const pruned = replies.slice(1);
  if (!opts.dryRun) {
    for (const reply of pruned) {
      try {
        fs.unlinkSync(reply.abs);
      } catch {
        // Report failures through the summary only.
      }
    }
  }

  console.log(`bridge: ${bridgeDir}`);
  console.log(`repo:   ${repoStamp}`);
  console.log(`mirror: ${written.length} file(s) ${opts.dryRun ? '(dry run)' : 'written'}`);
  console.log(`skipped: ${skipped.length + skippedWrites.length} file(s)`);
  for (const item of skipped) console.log(`  skip ${item.rel} — ${item.reason}`);
  for (const item of skippedWrites) console.log(`  skip ${item.rel} — ${item.reason}`);
  if (stale.length) {
    console.log(`stale: ${stale.length} file(s) ${opts.dryRun ? 'would remove' : 'removed'}`);
    for (const name of stale) console.log(`  stale ${name}`);
  }
  console.log(`protocol: ${protocolState}`);
  if (kept) console.log(`reply kept: ${kept.name}`);
  if (pruned.length) {
    console.log(`duplicates ${opts.dryRun ? 'would be pruned' : 'pruned'}: ${pruned.map((r) => r.name).join(', ')}`);
  }
  if (!kept) console.log('reply kept: (none)');
}

try {
  run();
} catch (error) {
  fail(error.message);
}
