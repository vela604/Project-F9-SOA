#!/usr/bin/env node
// tools/bundle.mjs — build a small upload bundle for one implementation step.
// Zero dependencies (Node >= 18). Works in Termux.
//
// Folder layout this tool expects (all paths derived from THIS file's location, so it works
// from any current directory):
//   <parent>/PnI/                plan files (PLAN, STEPS, PROTOCOL, STATE) + tools/bundle.mjs
//   <parent>/Project-F9-SOA/     the git repo root (src/, tests/, ...)
//   <parent>/_bundle/            output: files named  S08a-V2__<flat-name>
//   <parent>/Project-Falcon-9/   old 2D repo (optional, for `ref:` lines)
//
// Usage:
//   node PnI/tools/bundle.mjs S08a                 build a NEW version (V1, V2, ...) in _bundle/
//   node PnI/tools/bundle.mjs S08a --list          show what would be included, write nothing
//   node PnI/tools/bundle.mjs S08a --strip         drop full-line // comments + blank runs in .js/.mjs
//   node PnI/tools/bundle.mjs S08a --budget 80000  warn when total chars exceed this (default 120000)
//   node PnI/tools/bundle.mjs S08a --extra src/a.js:1-80,src/b.js   add files to the LATEST version
//   node PnI/tools/bundle.mjs S08a --v 3           force a version number (overwrites that version)
//   node PnI/tools/bundle.mjs --clean              delete all S##-V##__ files from _bundle/
//   Other flags: --repo <dirname>  --out <dir>  --old <dir>
// Env overrides: F9_REPO, OLD_REPO
//
// Context block syntax inside IMPLEMENTATION_STEPS.md (```context ... ```):
//   doc:  path[#1,4.8]     whole doc, or only numbered plan sections (## 4. / ### 4.8)
//   file: path[:a-b]       file or 1-based inclusive line range
//   glob: dir/**/*.js      pattern (** = any depth, * = any chars except /)
//   ref:  path[:a-b]       file from the OLD repo (data/real numbers only)

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// ---- the only place folder names / defaults live ----
const CFG = {
  repoDir: 'Project-F9-SOA',
  oldRepoDir: 'Project-Falcon-9',
  outDir: '_bundle',
  stepsFile: 'IMPLEMENTATION_STEPS.md',
  alwaysDocs: ['PROTOCOL.md', 'STATE.md'],
  budgetChars: 120000,
  skipDirs: ['node_modules', '.git', '_bundle'],
};
const HERE = path.dirname(fileURLToPath(import.meta.url));
const PNI = path.resolve(HERE, '..');            // PnI/
const PARENT = path.resolve(PNI, '..');          // folder holding PnI, repo, _bundle
const STEPS_FILE = CFG.stepsFile;
const ALWAYS_DOCS = CFG.alwaysDocs;
const SKIP_DIRS = new Set(CFG.skipDirs);

// ---------------------------------------------------------------- args
const argv = process.argv.slice(2);
const opts = { out: null, repo: null, old: null, strip: false, list: false, clean: false,
               budget: CFG.budgetChars, extra: null, step: null, v: null };
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a === '--strip') opts.strip = true;
  else if (a === '--list') opts.list = true;
  else if (a === '--out') opts.out = argv[++i];
  else if (a === '--repo') opts.repo = argv[++i];
  else if (a === '--old') opts.old = argv[++i];
  else if (a === '--clean') opts.clean = true;
  else if (a === '--v') opts.v = Number(argv[++i]);
  else if (a === '--budget') opts.budget = Number(argv[++i]);
  else if (a === '--extra') opts.extra = argv[++i];
  else if (a === '--help' || a === '-h') { usage(); process.exit(0); }
  else if (!a.startsWith('--') && !opts.step) opts.step = a;
  else { console.error(`Unknown argument: ${a}`); usage(); process.exit(2); }
}
function usage() {
  console.log('Usage: node PnI/tools/bundle.mjs <STEP_ID> [--list] [--strip] [--budget N] [--v N]\n' +
              '       node PnI/tools/bundle.mjs <STEP_ID> --extra "path[:a-b],path2"\n' +
              '       node PnI/tools/bundle.mjs --clean');
}
if (!opts.step && !opts.clean) { usage(); process.exit(2); }
if (opts.extra && !opts.step) { console.error('--extra needs a step id (adds to that step\'s latest version)'); process.exit(2); }

const REPO = path.resolve(opts.repo ? path.resolve(process.cwd(), opts.repo) : path.join(PARENT, process.env.F9_REPO || CFG.repoDir));
const OLD_REPO = path.resolve(opts.old || process.env.OLD_REPO || path.join(PARENT, CFG.oldRepoDir));
const OUT = path.resolve(opts.out ? path.resolve(process.cwd(), opts.out) : path.join(PARENT, CFG.outDir));

// ---------------------------------------------------------------- helpers
const rd = (p) => fs.readFileSync(p, 'utf8');
const flat = (rel, prefix = '') => prefix + rel.replace(/\\/g, '/').replace(/\//g, '__');
const approxTokens = (chars) => Math.round(chars / 3.5);

function parseRange(spec) {            // "path:10-50" -> {file, a, b}
  const m = spec.match(/^(.*?):(\d+)-(\d+)$/);
  return m ? { file: m[1], a: Number(m[2]), b: Number(m[3]) } : { file: spec, a: null, b: null };
}

function globToRegex(pattern) {
  let re = '';
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i];
    if (c === '*') {
      if (pattern[i + 1] === '*') { re += '.*'; i++; if (pattern[i + 1] === '/') i++; }
      else re += '[^/]*';
    } else if ('.+^${}()|[]\\'.includes(c)) re += '\\' + c;
    else if (c === '?') re += '[^/]';
    else re += c;
  }
  return new RegExp('^' + re + '$');
}

function walk(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(e.name)) continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else out.push(p);
  }
  return out;
}

function expandGlob(pattern, base) {
  const firstWild = pattern.search(/[*?]/);
  const prefix = firstWild === -1 ? pattern : pattern.slice(0, pattern.lastIndexOf('/', firstWild) + 1);
  const re = globToRegex(pattern);
  return walk(path.join(base, prefix))
    .map((f) => path.relative(base, f).replace(/\\/g, '/'))
    .filter((rel) => re.test(rel))
    .sort();
}

// numbered-section extraction from the plan: "## 4. Title" / "### 4.8 Title"
function extractSections(text, selectors) {
  const lines = text.split('\n');
  const heads = [];
  lines.forEach((ln, i) => {
    const m = ln.match(/^(#{2,3})\s+(\d+(?:\.\d+)?)\.?\s/);
    if (m) heads.push({ i, level: m[1].length, num: m[2] });
  });
  const keep = new Set();
  const missing = [];
  for (const sel of selectors) {
    const h = heads.find((x) => x.num === sel);
    if (!h) { missing.push(sel); continue; }
    let end = lines.length;
    for (const n of heads) if (n.i > h.i && n.level <= h.level) { end = n.i; break; }
    for (let k = h.i; k < end; k++) keep.add(k);
  }
  const body = [...keep].sort((a, b) => a - b).map((k) => lines[k]).join('\n');
  return { body, missing };
}

function stripJs(text) {
  const out = [];
  let blank = 0;
  for (const ln of text.split('\n')) {
    if (/^\s*\/\/(?!\s*(@ts-|#|eslint))/.test(ln)) continue;       // full-line comments
    if (ln.trim() === '') { if (++blank > 1) continue; } else blank = 0;
    out.push(ln);
  }
  return out.join('\n');
}

function excerpt(text, a, b, file, strip) {
  const lines = text.split('\n');
  let slice = lines.slice(Math.max(0, a - 1), b).join('\n');
  if (strip && /\.(m?js)$/.test(file)) slice = stripJs(slice);
  const tag = `[excerpt: lines ${a}-${Math.min(b, lines.length)} of ${file}]`;
  return (/\.(md|html?)$/i.test(file) ? `<!-- ${tag} -->\n` : `// ${tag}\n`) + slice + '\n';
}

// ---------------------------------------------------------------- step lookup
function loadStep(stepId) {
  const fp = path.join(PNI, STEPS_FILE);
  if (!fs.existsSync(fp)) throw new Error(`${STEPS_FILE} not found in ${PNI}`);
  const text = rd(fp);
  const lines = text.split('\n');
  const heads = [];
  lines.forEach((ln, i) => { const m = ln.match(/^## (S\d+[a-z]?)\b/); if (m) heads.push({ i, id: m[1] }); });
  let h = heads.find((x) => x.id.toLowerCase() === stepId.toLowerCase());
  let note = '';
  if (!h) {                                   // S08a -> fall back to S08
    const base = stepId.replace(/[a-z]$/i, '');
    h = heads.find((x) => x.id.toLowerCase() === base.toLowerCase());
    if (h) note = `(No separate "${stepId}" section — using "${base}"; do only the "${stepId}" part as noted in STATE.md.)`;
  }
  if (!h) throw new Error(`Step "${stepId}" not found in ${STEPS_FILE}. Known: ${heads.map((x) => x.id).join(', ')}`);
  const next = lines.findIndex((ln, i) => i > h.i && /^(## |# )/.test(ln));
  const section = lines.slice(h.i, next === -1 ? lines.length : next).join('\n').replace(/\n---\s*$/, '');
  const ctx = section.match(/```context\n([\s\S]*?)```/);
  const entries = ctx
    ? ctx[1].split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#'))
        .map((l) => { const m = l.match(/^(doc|file|glob|ref):\s*(.+)$/); return m ? { kind: m[1], spec: m[2].trim() } : null; })
        .filter(Boolean)
    : [];
  return { id: h.id, section, entries, note };
}

// ---------------------------------------------------------------- build item list
function buildItems(entries) {
  const items = [];                       // {name, content, source, warn?}
  const seen = new Set();
  const add = (name, content, source, warn) => {
    if (seen.has(name)) return; seen.add(name);
    items.push({ name, content, source, warn });
  };
  const addFile = (base, spec, prefix, label) => {
    const { file, a, b } = parseRange(spec);
    const full = path.join(base, file);
    if (!fs.existsSync(full)) { items.push({ name: flat(file, prefix), source: label + file, missing: true }); return; }
    let text = rd(full);
    if (a !== null) text = excerpt(text, a, b, file, opts.strip);
    else if (opts.strip && /\.(m?js)$/.test(file)) text = stripJs(text);
    add(flat(file, prefix) + (a !== null ? `.L${a}-${b}` : ''), text, label + file);
  };

  for (const f of ALWAYS_DOCS) addFile(PNI, f, '', '');

  for (const e of entries) {
    if (e.kind === 'doc') {
      const [docPath, sel] = e.spec.split('#');
      const baseDir = fs.existsSync(path.join(PNI, docPath)) ? PNI : REPO;
      const full = path.join(baseDir, docPath);
      if (!fs.existsSync(full)) { items.push({ name: flat(docPath), source: docPath, missing: true }); continue; }
      if (!sel) { addFile(baseDir, docPath, '', ''); continue; }
      const { body, missing } = extractSections(rd(full), sel.split(',').map((s) => s.trim()));
      const nm = flat(docPath).replace(/\.md$/, '') + `.sections-${sel.replace(/,/g, '_')}.md`;
      add(nm, body + '\n', `${docPath}#${sel}`, missing.length ? `sections not found: ${missing.join(',')}` : '');
    } else if (e.kind === 'file') {
      addFile(fs.existsSync(path.join(PNI, parseRange(e.spec).file)) ? PNI : REPO, e.spec, '', '');
    } else if (e.kind === 'glob') {
      const hits = expandGlob(e.spec, REPO);
      if (!hits.length) items.push({ name: e.spec, source: e.spec, missing: true });
      for (const rel of hits) addFile(REPO, rel, '', '');
    } else if (e.kind === 'ref') {
      addFile(OLD_REPO, e.spec, 'OLDREPO__', 'OLD:');
    }
  }
  return items;
}

// ---------------------------------------------------------------- output
const verRe = (step) => new RegExp('^' + step.replace(/[^\w]/g, '\\$&') + '-V(\\d+)__');

function existingVersions(step) {
  if (!fs.existsSync(OUT)) return [];
  const re = verRe(step);
  const vs = new Set();
  for (const f of fs.readdirSync(OUT)) { const m = f.match(re); if (m) vs.add(Number(m[1])); }
  return [...vs].sort((a, b) => a - b);
}

function report(items, prefix) {
  let total = 0;
  const rows = items.map((it) => {
    const chars = it.content ? it.content.length : 0;
    total += chars;
    return { name: prefix + it.name, chars, tok: approxTokens(chars), status: it.missing ? 'MISSING (not created yet?)' : (it.warn || 'ok') };
  });
  const w = Math.max(10, ...rows.map((r) => r.name.length));
  console.log('\n' + 'file'.padEnd(w) + '  chars   ~tokens  status');
  for (const r of rows) console.log(r.name.padEnd(w) + '  ' + String(r.chars).padStart(6) + '  ' + String(r.tok).padStart(7) + '  ' + r.status);
  console.log('-'.repeat(w + 30));
  console.log('TOTAL'.padEnd(w) + '  ' + String(total).padStart(6) + '  ' + String(approxTokens(total)).padStart(7));
  if (total > opts.budget) console.log(`\n!! Over budget (${total} > ${opts.budget} chars). Try --strip, narrower line ranges, fewer globs, or split the step (S08a/S08b).`);
  return total;
}

function main() {
  if (opts.clean) {
    const re = /^S\d+[a-z]?-V\d+__/;
    let n = 0;
    if (fs.existsSync(OUT)) for (const f of fs.readdirSync(OUT)) if (re.test(f)) { fs.rmSync(path.join(OUT, f)); n++; }
    console.log(`Removed ${n} bundle file(s) from ${OUT}`);
    return;
  }

  const step = loadStep(opts.step);
  const stepId = opts.step;                                // keep the id the user asked for (e.g. S08a)
  const vs = existingVersions(stepId);

  if (opts.extra) {                                        // add-on mode -> latest version
    const v = vs.length ? vs[vs.length - 1] : 1;
    const prefix = `${stepId}-V${v}__`;
    const entries = opts.extra.split(',').map((s) => ({ kind: 'file', spec: s.trim() })).filter((e) => e.spec);
    const items = buildItems(entries).filter((it) => !ALWAYS_DOCS.some((d) => it.name === d));
    if (!opts.list) { fs.mkdirSync(OUT, { recursive: true }); for (const it of items) if (it.content != null) fs.writeFileSync(path.join(OUT, prefix + it.name), it.content); }
    report(items, prefix);
    console.log(opts.list ? '\n(list only)' : `\nAdded to ${OUT} as ${prefix}*`);
    return;
  }

  const v = opts.v || (vs.length ? vs[vs.length - 1] + 1 : 1);
  const prefix = `${stepId}-V${v}__`;
  const items = buildItems(step.entries);
  const total = report(items, prefix);

  if (opts.list) { console.log(`\n(list only — would write ${prefix}* into ${OUT})`); return; }

  fs.mkdirSync(OUT, { recursive: true });
  if (opts.v) for (const f of fs.readdirSync(OUT)) if (f.startsWith(prefix)) fs.rmSync(path.join(OUT, f));   // overwrite same version
  for (const it of items) if (it.content != null) fs.writeFileSync(path.join(OUT, prefix + it.name), it.content);

  const fileList = items.filter((i) => i.content != null).map((i) => `- \`${prefix}${i.name}\`  ←  ${i.source || i.name}`).join('\n');
  const missing = items.filter((i) => i.missing).map((i) => `- ${i.source}`).join('\n');
  const prompt =
`You are continuing PROJECT-F9_3D. Follow \`PROTOCOL.md\` (uploaded; file names carry the prefix \`${prefix}\`). Read order: PROTOCOL.md → STATE.md → this step → the uploaded files.

**Do step ${stepId} only (bundle ${prefix.replace(/__$/, '')}).** ${step.note}
Deliver complete files (not fragments), node tests for the step, and the \`STATE.md\` change note
(including "Next:" and the exact files I must upload for the next step).
If something is missing, ask for exact file paths / line ranges — do not ask for the whole repo.
Do not copy structure from the old 2D repo; \`OLDREPO__*\` files are data/real-number references only.

---
${step.section}

---
### Uploaded files (flat name ← original path; \`__\` in a name stands for \`/\`)
${fileList}
${missing ? `\n### Not found (may not exist yet — ignore if created by a later step)\n${missing}\n` : ''}
Approx size: ${total} chars ≈ ${approxTokens(total)} tokens.
`;
  fs.writeFileSync(path.join(OUT, `${prefix}PROMPT.md`), prompt);
  console.log(`\nWrote ${prefix}* into ${OUT}\nUpload those files and paste ${prefix}PROMPT.md.`);
}

try { main(); } catch (e) { console.error('bundle.mjs: ' + e.message); process.exit(1); }
