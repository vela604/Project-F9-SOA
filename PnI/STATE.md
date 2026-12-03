# STATE — PROJECT-F9_3D

**Current milestone:** M1 (Simulator)
**Current step:** S08a — vehicle assembly and mass properties (next; not started)
**Repository:** `Project-F9-SOA` (sibling of `PnI/`)
**Branch:** `feature/s06b-structures`
**Verified HEAD:** `3f65501cf50295f5f6faa655bde19e35a68309b3`
**2D reference repo:** `Project-Falcon-9` — requirements and real-world data only; never an architecture template.
**Planning files:** `PnI/`; generated bundles: `_bundle/`.

## Step status

| Step | Title | Status |
|------|-------|--------|
| S01 | Repo skeleton, constants, tooling | done |
| S02 | Math library | done |
| S03 | Frames & Earth model | done |
| S04 | Atmosphere, wind, ephemeris, sites | done |
| S05 | Parts registry, materials, propellants | done |
| S06 | Structures, tanks, 3-layer mass | done |
| S07 | Engines, actuators, layouts | done |
| S08 | Assembly, massprops, feed | todo |
| S09 | Aero surfaces, heating | todo |
| S10 | Vehicle data & stack builder | todo |
| S11 | Rigid-body core | todo |
| S12 | Bus, events, recorder, scripted ascent | todo |
| S13 | Staging, multi-body, FH separation, fairing | todo |
| S14 | Landing hardware & contact | todo |
| S15 | Snapshots, cheat, fast-forward | todo |
| S16 | Render core | todo |
| S17 | Cameras, local & planet view | todo |
| S18 | Full-control UI framework | todo |
| S19 | Telemetry, graphs, body cards | todo |
| S20 | Fleet pages | todo |
| S21 | Base scenery & sim-minimal | todo |
| S22 | Validation & M1 exit | todo |

Status values: `todo` · `in-progress` · `done` · `blocked`.

### Substatus

- **S05:** S05-A schema, S05-B registry, S05-C materials, S05-D propellants and final integration review accepted.
- **S06:** S06a geometry/tank work and audit complete; S06b structures and mass reporting integrated. S06 accepted as done.
- **S07:** engine data/performance, actuator model, engine layouts, RCS reference model and validation contracts complete. Final code commit pushed and locally verified.
- **S08:** split is S08a assembly + massprops, then S08b feed + fueling. Neither has started. S08a bundle context must be corrected before implementation.

### Current repository checkpoint

S07 final commit: `3f65501cf50295f5f6faa655bde19e35a68309b3`

User-reported verification at this checkpoint:
- `npm test`: 533/533 passed, 0 failures, 38 files.
- `npm run check`: `check-constants` OK (38 files, 0 problems).
- `check-boundaries` OK (34 files, 0 problems).
- Local and remote branch SHA matched after push.

The final S07 commit changed five files:
`src/parts/engine-data.js`, `src/parts/rcs.js`,
`tests/parts/engines.test.mjs`, `tests/parts/layouts.test.mjs`,
`tests/parts/rcs.test.mjs`.

The earlier S07 commits on this branch include:
`32ecfa1`, `d55dd98`, `63395d5`, `eaeab4c`, `8c31843`.
Do not reset or rewrite this history.

## Open issues
- S08a/S08b bundle context budgets and missing-file warnings must be checked with `bundle.mjs --list` before bundle generation.

### S06 — remaining engineering qualification limits

- S06a tank models do not establish full pressure-vessel qualification. Buckling, knuckle bending, welds, fatigue, fracture/proof testing, temperature-corrected allowables, flat-plate edge moment/deflection, slosh and baffle loads remain outside the model. `wall.qualificationGaps` is authoritative; do not describe a tank as fully pressure-qualified.
- S06b structures retain qualification gaps: shell buckling beyond supplied knockdown, joints/cut-outs/local load introduction, thermal/acoustic/dynamic load cases, and leg column buckling/hinge-lock sizing are not established.
- S06a audit details and changed contracts remain in `S06a_AUDIT.md`.

### S07 — documented data and geometry limitations

- Super Heavy outer-ring lower-bound radius is about 4.159 m using the historical FAA 1.301 m exit diameter. The exit-circle extent is about 4.81 m, roughly 0.31 m beyond the 4.5 m hull radius. This remains a deliberate `hull_protrusion` warning, not a resolved fit.
- Historical FAA exit diameter is an explicit layout geometry assumption; equivalence with current Raptor V3 is not established. Current V3 records intentionally keep exit diameter/area, vacuum exhaust velocity, maximum mass flow and several operating limits unknown.
- Falcon 9 Octaweb outer radius (1.3 m), Starship Ship ring radii (0.9 m / 2.3 m), and azimuth origins are estimates. Falcon 9 all-nine-engine gimbal capability remains an assumption.
- No Falcon Heavy 3-core engine layout is included; core-to-core placement belongs to the multi-body vehicle architecture.
- The RCS layout is generic GN2 reference geometry, not Falcon 9 hardware. Its 0.1 N nitrogen thruster is a laboratory reference; vehicle RCS thrust/count/positions are not established.
- Merlin 1D sea-level Isp comparison retains a known 2.2% literature discrepancy. It is reported as a known discrepancy, not silently forced inside the 1% target.
- Raptor 3 current V3 has nominal thrust figures in its datasheet, but no independent pressure-aware thrust calculation is claimed where the necessary performance inputs are unknown.
- PWM in the RCS command helper is an ideal deterministic gate; valve lag, minimum impulse bit and pulse transients are not modelled. Direct force is per-thruster, not a vehicle-level wrench allocator.

### S08 — bundle preparation blocker

- `node PnI/tools/bundle.mjs S08a --list --budget 120000` was a preview only; it wrote no bundle files.
- Current result: 446,592 characters (~127,598 estimated tokens), above the 120,000-character budget.
- `IMPLEMENTATION_STEPS.md` still has one generic `S08` heading. The bundler falls back from S08a to that whole section and includes broad `src/parts/*.js` and `src/math/*.js` globs.
- Before starting S08a, split the implementation specification into explicit `S08a` and `S08b` headings and replace broad globs with a targeted, budget-checked context list. S08a must not implement feed; S08b starts after S08a is accepted.

### Earlier unresolved issues preserved from the previous project state

- S01: `DEFAULTS` values in constants.js are provisional. Physical values were typed from the named standards, not re-checked against source documents.
- S01: Plan §4.1 not edited. It omits the `bundle` script (required by the step), `tools/lib/`, `tests/harness.mjs`, `tests/helpers.mjs`.
- S01: boundary rules assumed where the plan is silent: ui may import render, not the reverse; render/ui may not import sensors/gnc/prism; gnc may import any `sensors/` file; core may not import packages; only `*-node.js` may import `node:`.
- S01: boundary check covers direct imports in .js/.mjs only (no HTML inline scripts, no re-export chains; `sim/bus.js` must not re-export truth state).
- S01: constants scan skips `tests/` and JSON data. A literal in `src/` equal to the current SIM_HZ or DT fails (e.g. 100 or 0.01 at 100 Hz).
- S01: tested on Node 22 only (`engines` says >=18). `npm run bundle` tested against a stub, not the real bundle.mjs.
- S01: `src/config/features.js` remains unassigned to an implementation step.
- S02: Without renormalisation, 1e6 exact-exponential quaternion steps drift approximately 7e-12 (>1e-12 target); the S11 core must call `quat.renormalize` every step.
- S02: `prng.gaussian` uses Box-Muller (`Math.log`, `Math.cos`, `Math.sin`): bit-identical within one engine, but not guaranteed across engines/platforms.
- S02: `quat.toEulerZYX` treats `cos(pitch) < DEFAULTS.tolerance.absolute` as gimbal lock (roll := 0; yaw takes the remaining rotation).
- S02: `velocityVerlet` is for position-only forces; velocity-dependent thrust/aero should use `rk4`. Decide the integration strategy in S11 (Plan §4.7).
- S02: `mat3.invert` uses a relative singularity threshold: |det| <= tol * maxAbs^3.
- S02 (deferred, do after S03, not blockers): `stats.quantile()` with Infinity endpoints; typed arrays exposed by interpolation tables are mutable; `Prng.setState()` does not validate malformed snapshots.
- S03: ECI is a spin-axis-aligned inertial frame (+Z = rotation axis), with no precession, nutation or polar motion. Rotation phase theta = theta0 + omega*SECONDS(tick), theta0 = 0 by default (ECI = ECEF at tick 0). S04's ephemeris must express Sun/Moon in this same frame and, if it uses a real date, choose theta0 for that epoch (pass it to `earthRotationAngle`).
- S03: Rotation angle is passed explicitly to every ECI<->ECEF function (`theta`), computed once per tick via `earthRotationAngle(tick, theta0)`. There is no global epoch state.
- S03: Gravity is gravitation only (central + J2, ECI, valid for r >= a). No J3/J4, tides or centrifugal term. Surface values match WGS84 normal gravity to ~4e-5 m/s^2 (equator) and ~1.2e-4 m/s^2 (pole). GM includes the atmosphere (WGS84).
- S03: `ecefToGeodetic` throws within 0.001*b (~6.4 km) of the Earth's centre, where the normal is not unique. Longitude at the exact poles is returned as 0.
- S03: `src/frames/ellipsoid.js` was added because geodetic conversion (frames) needs the WGS84 derived geometry and frames may not import world; `world/earth.js` re-exports it.
- S03: `createSiteFrame` returns a frozen object, but its typed arrays (`ecef`, `enuFromEcef`) stay mutable by convention (same class of issue as the deferred S02 interp item).
- S03: the IMPLEMENTATION_STEPS S03/S04 context blocks do not list `src/frames/ellipsoid.js`, `src/world/earth.js` or `src/config/units.js`; add them to S04 (see Next).
- S03: PROJECT-F9_3D_PLAN.md was not in the bundle, so Plan §4/§6 were not edited (see Proposals).
- S04: `src/config/constants.js` gained `US76`, `WIND`, `EPHEMERIS` blocks (the single source for the atmosphere layer table, wind defaults and Sun/Moon series coefficients). Values were typed from the named standards (US76 layer table, Astronomical Almanac low-precision formulas), not re-checked against the source documents; tests check them against published results (US76 table values, equinox/solstice/eclipse/phase dates).
- S04: above 86 km the atmosphere is an isothermal extrapolation, NOT US76: ~3 % high at 100 km, ~25 % low at 120 km, ~20x low at 150 km. Fine for ascent drag; unusable for orbit decay (a later step would need the US76 86-1000 km table). Below -5 km values are clamped. The temperature offset leaves pressure standard.
- S04: wind is horizontal only (up = 0). The default profile is illustrative, not a sounding. Gusts/shear are pure functions of (altitude, time, seed), so they are replay-safe, but they vary with altitude and time only, not with lateral position.
- S04: ephemeris treats UT as TT and ignores precession over a run (fine for hours/days). Sun ~0.05 deg, Moon ~0.3 deg / ~1 % distance. No Earth-shadow/eclipse test yet (Sun/Moon angular radii are provided for it).
- S04: `theta0` for a dated scenario is `createEphemeris({ jd0 }).theta0` and must be passed to `earthRotationAngle(tick, theta0)`; nothing enforces that the sim uses the same value.
- S04: sites data is approximate (about 0.01 deg) and heights are ellipsoid heights with sea surface = ellipsoid (flat geoid). Vehicle ids in `compatibleVehicles` (`f9b5`, `fh`, `starship`) are assumed; S10 must use the same ids or edit `data/sites.json`. `parts` are plain names; S21 gives them geometry.
- S04: sites registry is split: `sites.js` is pure (takes parsed JSON), `sites-node.js` reads `data/sites.json` with `node:fs`. The browser build must fetch the file and call `createSitesRegistry`.
- S04: `surfaceDistance` maps the ECEF chord onto a mean-radius sphere (~0.3 % error); used only for ocean-area membership.
- S04: `npm run check` (check-constants / check-boundaries) was NOT run: those tools were not in the bundle. I only grepped the new src files for 80, 0.0125, 9.80665 and other constants.js values, and read the imports by hand (config/math/frames only; `node:` only in `sites-node.js`).
- S04: the ocean wave field named in Plan §6 is not part of S04's deliverable and is not implemented.
- S04 hardening: `buildProfile()` in `src/world/wind.js` still accepts `Infinity` in profile speeds because it checks only `speed >= 0`. Reject non-finite profile speeds and add a regression test in a separate focused fix.

## Proposals (not yet decided)
- Add a check that rejects `Math.random`, `Date.now`, `window`, `document` in core (Plan §2.5-6, PROTOCOL §2.5); S01 only checks imports.
- Plan §6 (frames) text to add: the ECI/ECEF/geodetic/ENU/velocity conventions in the header comment of `src/frames/frames.js` are the written definition; Plan should link to it rather than duplicate it. Plan §4.1 file list: add `frames/ellipsoid.js`, `frames/frames.js`, `world/earth.js`, `world/gravity.js`.
- Plan §6/§8 text: the real API is `createSiteFrame` (not `siteFrame`); sites load via `createSitesRegistry(json)` plus a Node loader; atmosphere/wind/ephemeris live in `src/world/`. Plan §4.1 file list: add `world/{atmosphere-us76,wind,ephemeris,sites,sites-node}.js` and `data/sites.json`. PnI/ plan files were not in the bundle, so none were edited.

## Change log (newest first)
### 2026-12-03 · S07 · final code closure
Did: completed engine/actuator contracts, F9/MVac/Starship engine layouts, RCS reference model and validation; current Raptor V3 records are separated from 2024 developmental history.
Files: `src/parts/{engine-data,engines,actuators,engine-layout-data,engine-layouts,rcs-data,rcs}.js`; associated engine, actuator, layout and RCS tests; `src/config/constants.js` angle default.
Contracts: RCS exposes layout validation and deterministic duty/PWM/per-thruster-force command evaluation; limitations are recorded under Open issues. No Plan locked decision changed.
Tests: user-reported real repository `npm test` 533/533; constants check 38 files / 0 problems; boundaries check 34 files / 0 problems.
Commit: `3f65501cf50295f5f6faa655bde19e35a68309b3`, pushed to `origin/feature/s06b-structures`; local and remote SHA matched.
Next: repair S08a/S08b implementation-step context and bundle budget before beginning S08a.

### 2026-12-02 · S06b · structural mass completion
Did: completed S06b structural mass foundations and F9B5 mass-report/provenance integration on the accepted S06 branch history.
Files: S06 work includes `src/math/geometry.js`, `src/parts/structures.js`, `src/parts/mass-layers.js`, `src/parts/tanks.js` and associated tests.
Contracts: see `S06a_AUDIT.md` for S06a tank/geometry contract changes; structural mass reports retain physical, subsystem and calibration layers.
Tests: no isolated S06b-only count is preserved here; S06 is included in the subsequently user-verified full-repository S07 closure suite.
Commits in history: `15c43e9` (S06b structural foundations), `beaaaa8` (F9B5 mass reporting and provenance).
Next: S07 engine and actuator implementation.


### 2026-12-02 · S06a baseline · Codebuff
Did: added shared geometry and tank model; corrective pass addressed dome membrane sizing, flat-bulkhead status, baffle displacement and quadrature cache safety.
Files: src/math/geometry.js, src/parts/tanks.js, tests/math/geometry.test.mjs, tests/parts/tanks.test.mjs
Contracts: added geometry mass-property helpers; revised tank wall status, capacity and state outputs; fillFraction uses fluid-available volume.
Tests: Codebuff-reported 408/408 and npm run check pass on Node 26.13.1; Termux/Node 22 not verified.
Next: independent Claude S06a engineering audit and refinement from cde06d9. S06b not started.
Notes: implementation is on experiment/s06a-tanks; main remains unchanged.

### 2026-12-02 · S05-D + final integration review
Did: completed propellant catalog and review corrections; validated pressurant and notEstablished records, quantity provenance, engine-specific O/F, component-derived bulk density and chilled LOX limitations. Final schema/registry/material/propellant integration review accepted.
Files: src/parts/propellants.js, tests/parts/propellants.test.mjs, tests/parts/propellants-registry.test.mjs
Contracts: propellant records include mixtureRatio.{basis,referenceEngine,scope,chamber,gasGenerator} and quantity.rangeMeaning. Existing S05-A/B/C contracts remain intact.
Tests: user-reported real-repo npm test 360/360; check-constants 26 files / 0 problems; check-boundaries 22 files / 0 problems; git diff --check clean.
Commit: 31d9b666e2733715a6eb95244713481ca9a5fb02 (pushed to main).
Next: S06a — tanks.
Notes: Merlin source names the reference engine Merlin 5; code currently says Merlin 1D. Preserve this naming distinction for S07 source reconciliation. Chilled densities remain estimates; N2 gas density is ideal-gas only; hydrazine is a placeholder.

### 2026-12-02 · S05-C correction · material data provenance
Did: corrected material source provenance, condition metadata, and reference values; added consistent `nominalFibreVolume` record shape.
Files: src/parts/materials.js, tests/parts/materials.test.mjs
Contracts: material record shape includes `nominalFibreVolume`; density/strength/emissivity provenance metadata refined.
Tests: user-reported local run: npm test 320/320; check-constants 25 files / 0 problems; check-boundaries 21 files / 0 problems; git diff --check clean.
Commit: fb90052c76841e34bd426bd0c504004a19defba4 (pushed to main).
Next: S05-D propellants. Notes: final S05 integration review remains after S05-D.

### 2026-12-01 · S05-C · materials catalog
Did: added the six-material reference catalog with source/evidence and property-condition metadata.
Files: src/parts/materials.js, tests/parts/materials.test.mjs
Contracts: added MATERIALS, getMaterial, hasMaterial, listMaterials, resolveMaterialRef APIs.
Tests: user-reported local run: npm test 320/320; check-constants 25 files / 0 problems; check-boundaries 21 files / 0 problems (initial implementation verification before provenance correction was also reported as 320/320).
Commit: aef2989ce1daebd4fbb4aa6dcb50519e0b5c8bce.
Next: S05-D propellants; material catalog accepted after the subsequent correction commit above.

### 2026-12-01 · S05-B · part definition registry
Did: added the generic part definition registry using the existing parameter schema and optional catalog resolver.
Files: src/parts/registry.js, tests/parts/registry.test.mjs
Contracts: createPartRegistry with register/get/validate/has/list; metadata is snapshotted and frozen.
Tests: user-reported local run: npm test 293/293; check-constants 24 files / 0 problems; check-boundaries 20 files / 0 problems.
Commit: bacdeab6ce46b7e0538f2b859b6945d312f27fc3.
Next: S05-C materials catalog.

### 2026-12-01 · S05-A · parameter schema
Did: added SI parameter schemas, unit conversion, defaults, reference validation and readable validation errors.
Files: src/parts/schema.js, tests/parts/schema.test.mjs
Contracts: defineSchema / validateParams / resolveParams and unit-table APIs; caller unit descriptors are snapshotted.
Tests: user-reported local run after corrections: npm test 275/275; check-constants 23 files / 0 problems; check-boundaries 19 files / 0 problems.
Commit: 5cf4fd940955c2946744126d9948a14551a86938.
Next: S05-B part definition registry.

### 2026-12-01 · S04 hardening · steady wind finite-speed validation
Did: createWind steady mode now rejects non-finite speeds (Infinity, -Infinity, NaN) with RangeError.
Files: src/world/wind.js, tests/world/wind.test.mjs
Contracts: steady.speed error message now explicitly requires a finite number >= 0.
Tests: real repo npm test 253/253; npm run check clean (22 constants files, 18 boundary files); git diff --check clean. Claude scratch verification: 59/59.
Commit: 26f0e50c3a4e3dbfe77a11d7f419665380d60699
Notes/risks: Profile-mode speed validation remains open; see Open issues.

### 2026-12-01 · S04 · by Claude (claude-sonnet-5-5)
Did: US76 atmosphere (T, p, rho, a, mu; documented extrapolation), wind (none/steady/profile/stochastic, seeded pure-function gusts + shear), Sun/Moon ephemeris + sidereal theta0, sites registry + data/sites.json (3 pads, 3 LZs, droneship, ocean area). 47 new tests.
Files: src/config/constants.js (changed: +US76, WIND, EPHEMERIS), src/world/{atmosphere-us76,wind,ephemeris,sites,sites-node}.js, data/sites.json, tests/world/{atmosphere-us76,wind,ephemeris,sites}.test.mjs
Contracts: new APIs only; constants.js exports added, none removed. `atmosphere(out{T,p,rho,a,mu}, z, deltaT)`; `windAt` returns ENU [E,N,0] relative to the ground and `airVelocityEci` adds w x r; ephemeris gives unit ECI vectors + distance [m].
Tests: scratch repo (supplied files + a stub tests/helpers.mjs, no tools/check-*): 58/58 (11 constants + 47 new); the 47 new also pass with SIM_HZ=100. Full suite and `npm run check` NOT run on the real repo.
Next: S05 Parts registry, materials, propellants. Needs: `node PnI/tools/bundle.mjs S05 --list`, then the bundle (I have not seen IMPLEMENTATION_STEPS; if S05's context lacks them add `--extra src/config/constants.js,src/config/units.js`).
Notes/risks: see S04 Open issues (extrapolation limits, assumed vehicle ids, constants typed from standards).

### 2026-12-01 · S03 · by Claude (claude-sonnet-5-5)
Did: frames (ECI<->ECEF position/velocity with w x r, geodetic<->ECEF WGS84 <1 mm, ENU, site frames), Earth model, central+J2 gravity with potential. 41 new tests.
Files: src/frames/{ellipsoid,frames}.js, src/world/{earth,gravity}.js, tests/frames/frames.test.mjs, tests/world/{earth,gravity}.test.mjs
Contracts: new APIs only (see header of src/frames/frames.js for conventions); `theta` passed explicitly; geodetic triple is [lat, lon, alt] in rad/rad/m; ENU matrix rows are E, N, U.
Tests: in a partial scratch repo (only the files supplied, no tests/tools or tests/math/{quat,...}) npm test 81/81 (40 existing + 41 new), npm run check OK; with SIM_HZ=100 all S03 tests and both scans pass (only the three existing 80 Hz assertions in constants.test fail, as designed). Full 164+41 suite NOT run by Claude: not rerun on the real repo.
Next: S04 Atmosphere, wind, ephemeris, sites. Needs: `node PnI/tools/bundle.mjs S04 --extra src/frames/ellipsoid.js,src/world/earth.js,src/config/units.js` (its context already has frames.js and constants.js).
Notes/risks: sites registry should call createSiteFrame with radians (toSI(x, DEG)); ephemeris must share the ECI definition above.

### 2026-12-01 · S02 · by Claude (claude-sonnet-5-5)
Did: implemented the math library: vec3, quat, mat3, integrators, 1D/2D interpolation, seeded PRNG with Gaussian generation, and statistics. Added 85 tests.
Files: src/math/{vec3,quat,mat3,integrators,interp,prng,stats}.js, tests/math/{approx.mjs,vec3.test.mjs,quat.test.mjs,mat3.test.mjs,integrators.test.mjs,interp.test.mjs,prng.test.mjs,stats.test.mjs,determinism.test.mjs}
Contracts: allocation-free out-first API; matrices are row-major Float64Array(9); quaternions use [w,x,y,z] Hamilton convention, q = body→ECI; statistics expose quantile(xs, fraction), with fraction in [0,1].
Tests: Claude reports npm test 140/140 and npm run check clean. With SIM_HZ=100, math tests 85/85 and scans clean. Node 22. Quaternion norm drift after 1e6 renormalised steps <1e-12; determinism hashes match across repeated runs, including a restored mid-run snapshot; Mulberry32 cross-checked against the canonical algorithm for 1e5 draws across three seeds. These tests were not independently rerun on Termux.
Next: S03 Frames & Earth model. Include the S03 implementation-step specification and src/math/{vec3,quat,mat3}.js as API context in the next bundle.


### 2026-12-01 · S01 guidance frequency correction
Did: aligned GUIDANCE_HZ with locked Plan D04 at 80 Hz.
Files: src/config/constants.js, tests/config/constants.test.mjs
Contracts: GUIDANCE_EVERY_N_TICKS is the average interval; isGuidanceTick uses deterministic integer phase scheduling.
Tests: npm test 55/55 passed; npm run check passed.
Next: S02 math library.

### 2026-12-01 · S01 · by Claude (claude-sonnet-5-5)
Did: repo skeleton, constants + tick helpers, units, static server, constants + boundary checks, test runner.
Files: package.json, src/config/{constants,units}.js, tools/{serve,check-constants,check-boundaries}.mjs, tools/lib/{files,js-lex}.mjs, tests/{run,harness,helpers}.mjs, tests/{config,tools,runner}/*.test.mjs
Contracts: new constants/units/harness APIs; no plan text changed (see Open issues).
Tests: npm test OK (54/54), npm run check OK; SIM_HZ=100 OK; planted 9.80665 fails both. Node 22.
Next: S02 math library. Needs: `node PnI/tools/bundle.mjs S02 --extra package.json,src/config/constants.js,tests/harness.mjs,tests/run.mjs,tests/config/constants.test.mjs` → upload all `_bundle/S02-V1__*` (IMPLEMENTATION_STEPS not seen; preview with `--list`).

### Planning session · by Claude
Did: wrote PLAN, IMPLEMENTATION_STEPS, PROTOCOL, STATE, tools/bundle.mjs from an audit of the 2D repo.
Files: PnI/{PROJECT-F9_3D_PLAN.md, IMPLEMENTATION_STEPS.md, PROTOCOL.md, STATE.md, tools/bundle.mjs}
Contracts: none (initial)
Tests: bundle.mjs smoke-tested in a sandbox with the PnI / repo / _bundle layout; repo code does not exist yet
Next: S01. From the parent folder run `node PnI/tools/bundle.mjs S01` and upload `_bundle/S01-V1__*`.

## Change log

### 2026-12-03 — S08 planning split
- Did: Split the former broad S08 scope into S08a assembly/mass properties and S08b propellant feed.
- Files: Updated `IMPLEMENTATION_STEPS.md` and this STATE; misplaced S07 notes are archived under `PnI/archive/S07/`.
- Contracts: S08a owns the assembly tree and full 3D mass properties; S08b depends on S08a and owns per-tank feed routing.
- Tests: Planning-only change; no project source code or test results changed.
- Next: Preview S08a and S08b bundles with `--list`; verify context size and missing-file warnings before creating either bundle.
- Notes: Detached simulation-body creation and inherited velocity/momentum remain outside S08a.
