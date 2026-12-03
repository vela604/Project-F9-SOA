# PROTOCOL — how any AI (or human) works on this project

This project is built by **one person using several AI assistants, in short sessions with limited
context**. Everything below exists so that any AI can pick up exactly where the last one stopped
without re-uploading the whole repo.

## 0. Folder layout on the user's machine

```
<parent>/
  PnI/                  planning files: PROJECT-F9_3D_PLAN.md, IMPLEMENTATION_STEPS.md,
                        PROTOCOL.md, STATE.md, tools/bundle.mjs      (NOT inside the repo)
  Project-F9-SOA/       git repo root (src/, tests/, tools/ for check scripts, package.json ...)
  _bundle/              generated upload bundles, files named  S08a-V2__<flat-name>
  Project-Falcon-9/     old 2D repo (optional reference)
```
`S08a-V2__` = step id + bundle version (V1, V2, ... a new version per run; old ones are kept).
A `__` inside a flat name stands for `/` (e.g. `S08a-V2__src__parts__tank.js` = `src/parts/tank.js`).
Files in `PnI/` are edited in `PnI/` (not in the repo); code goes to `Project-F9-SOA/`.

## 1. File roles

| File | Role | Who edits |
|------|------|-----------|
| `PROJECT-F9_3D_PLAN.md` | Goals, architecture, locked decisions | Only on a decision change (add a Decision-Log row) |
| `IMPLEMENTATION_STEPS.md` | Chunked steps + per-step context lists | When a step is split/added/finished |
| `STATE.md` | **Current status + change log** (short notes) | **Every session, always** |
| `PROTOCOL.md` | This file | Rarely |
| `PnI/tools/bundle.mjs` | Builds the upload bundle for a step | Rarely |

## 2. Rules for every AI

1. **Read order:** `PROTOCOL.md` → `STATE.md` → the step text in `IMPLEMENTATION_STEPS.md` → the
   uploaded files. Do not ask for the whole repo; ask only for specific missing files/line ranges.
2. **Do only the requested step.** If you see a problem outside the step, record it in `STATE.md`
   under *Open issues* instead of fixing it silently.
3. **Locked decisions (Plan §3/§14) are not to be reopened.** If you believe one is wrong, say so
   in `STATE.md` → *Proposals* and continue with the locked choice.
4. **No hardcoded values.** Constants only from `src/config/constants.js`. No literals with physical
   meaning elsewhere. No branching on part `id`/role strings — use capabilities.
5. **Core stays headless and deterministic** (no DOM/Three.js/`Math.random`/`Date.now` in
   `src/` core). Respect the dependency direction (Plan §4.1).
6. **Library first:** if logic will be used twice, put it in a library/helper and call it.
7. **Contracts:** if you change a data shape, a command, a channel or a module API, update the
   relevant doc section in the same session and mark it in the change note (`Contracts: changed §x`).
8. **Tests:** add/extend node tests for your step; run `npm test` and `npm run check`; report the
   result honestly (including anything you could not run).
9. **Old repo (`Project-Falcon-9`, 2D):** use only as a source of *requirements and real-world
   numbers*. Do not copy its structure, naming or patterns. Prefer re-deriving from physics.
10. **Stop at a green checkpoint** if you are running out of room: leave tests passing, write the
    `STATE.md` note with exactly what remains, and propose the split (`S08a/S08b`).
11. **Deliver files whole** (complete files, not diff fragments) unless the user asks for patches.

## 3. The change note (mandatory, at the end of every session)

Append one entry to `STATE.md → Change log` (newest on top), **max ~6 lines**:

```
### 2026-12-03 · S08a · by <AI name/version>
Did: assembly tree + subtree detach + massprops (cached).
Files: src/vehicle/assembly.js, massprops.js, tests/vehicle/massprops.test.mjs
Contracts: none | changed §4.3 (attach point schema gained `allowedKinds`)
Tests: npm test OK (42/42), npm run check OK
Next: S08b feed system. Needs: <files/docs to upload — copy from `node PnI/tools/bundle.mjs S08b --list`>
Notes/risks: <one line, optional>
```

Also update the status table (`STATE.md → Step status`) and, if relevant, *Open issues*.

## 4. Starting a step (the user's routine, in Termux)

```
cd <parent>                                   # the folder that contains PnI/ and Project-F9-SOA/
node PnI/tools/bundle.mjs S08a --strip        # builds _bundle/S08a-V<next>__* (works from any cwd)
```
Then in the AI chat: upload the files `_bundle/S08a-V<n>__*` and paste `S08a-V<n>__PROMPT.md`.
The prompt already says what to read and what to deliver.
After the AI answers: copy the delivered code into `Project-F9-SOA/`, run `npm test` and `npm run check`
inside the repo, paste the AI's change note into `PnI/STATE.md`, commit the repo.

If the AI wants **more** context it names exact files/ranges; add them to the latest version:
`node PnI/tools/bundle.mjs S08a --extra src/vehicle/aero.js:1-120,src/sim/core.js`
Preview cost without writing: `--list`. Remove all old bundles: `node PnI/tools/bundle.mjs --clean`.

## 5. The context bundler (`PnI/tools/bundle.mjs`)

Zero-dependency Node script (works in Termux). It reads the step's ```` ```context ```` block from
`PnI/IMPLEMENTATION_STEPS.md` and writes **only** the listed pieces into `<parent>/_bundle/`, each
file prefixed `S<step>-V<version>__`:

- `doc: file[#sections]` → doc from `PnI/` (or repo), whole or only chosen plan sections (e.g. `#4,5`)
- `file: path[:a-b]` → file (from the repo) or a line range (header comment marks the excerpt)
- `glob: dir/**/*.js` → matching repo files
- `ref: path[:a-b]` → old-repo file (`<parent>/Project-Falcon-9`, or env `OLD_REPO`)

Always included: `PROTOCOL.md`, `STATE.md`, and the step text (in `PROMPT.md`).
Flags: `--strip` (drop full-line comments & blank runs in .js), `--budget N` (warn above N chars,
default 120000 ≈ 30k tokens), `--list`, `--extra a,b:1-50`, `--v N` (overwrite a given version),
`--clean`, `--repo/--out/--old` path overrides. Folder names live in one `CFG` object at the top of the
script. It prints a size table so you see the cost **before** uploading.

## 6. Decisions & plan changes

- Changing a locked decision: add a new row to Plan §14 (don't edit history), update §3 if needed,
  and add a line in `STATE.md → Change log`.
- Adding/reshaping a step: edit `IMPLEMENTATION_STEPS.md`; keep the ID stable; use `a/b` suffixes
  for splits; keep the `context` block accurate (the bundler depends on it).

## 7. Definition of done (per step)

- [ ] Step's *Done when* criteria met and tested
- [ ] `npm test` and `npm run check` pass (or failures explicitly listed in `STATE.md`)
- [ ] No new hardcoded values / no boundary violations
- [ ] Docs updated if any contract changed
- [ ] `STATE.md` change note written, step status updated

## 8. Suggested opening prompt (the bundler writes a filled version into `_bundle/PROMPT.md`)

> You are continuing PROJECT-F9_3D. Follow `PROTOCOL.md`. Do **step <ID>** from
> `IMPLEMENTATION_STEPS.md` only. Uploaded files are the full context you need; ask for exact
> additional files/line ranges if something is missing. Deliver complete files, tests, and the
> `STATE.md` change note including the "Next" step and the files I must upload for it.
