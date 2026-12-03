# STATE.md update for S08a (paste into PnI/STATE.md)

## 1. Step status table
Change the S08 row to: `| S08 | Assembly, massprops, feed | in-progress (S08a delivered, S08b todo) |`
and set "Current step" to `S08b — feed system and fueling (next; not started)`.

## 2. Change log entry (add at the top of "Change log (newest first)")

### 2026-12-03 · S08a · by Claude (claude-sonnet-5-5)
Did: vehicle assembly tree (stable ids, named attach points, kind compatibility, subtree detach/re-attach) and full-3D mass properties (R I Rᵀ + parallel axis, cached per node) with an off-axis `sector` centroid contract for ring fractions (fairing half).
Files: src/vehicle/assembly.js, src/vehicle/massprops.js, tests/vehicle/{helpers.mjs,assembly.test.mjs,massprops.test.mjs,massprops-parts.test.mjs}
Contracts: new §4.3 APIs (see below); part local properties gain optional `sector: { fraction, meanRadius?, radialZMoment? }` and a full form `{ mass, centroid, inertiaMatrix | inertia }`. structures.js / tanks.js NOT changed.
Tests: Claude scratch repo (stub constants/mat3/quat built from the uploaded excerpts, no real structures/tanks/geometry): tests/vehicle/{assembly,massprops}.test.mjs 22/22 pass (also with tolerance.relative 1e-12 and 1e-6). `massprops-parts.test.mjs` (real buildStructure + shipped JSON) was NOT run by Claude (syntax checked only). `npm test` and `npm run check` NOT run on the real repo.
Next: S08b feed system and fueling. Needs: `node PnI/tools/bundle.mjs S08b --list` first; then upload src/vehicle/assembly.js, src/vehicle/massprops.js, tests/vehicle/helpers.mjs, src/parts/tanks.js (createTank/createTankState/createTankStateFromMasses/tankMassProperties sections), src/parts/engines.js + engine-data.js (thrust/mass-flow API), src/parts/propellants.js (mixtureRatio fields), the S08b step text.
Notes/risks: see Open issues below.

## 3. Contract summary (S08a)

**Frames and transforms.** Quaternion [w,x,y,z] Hamilton, child → parent: `p_parent = R(q) p_child + t`. Child mount frame (its attach point, default its origin) coincides with the parent point frame, plus optional extra `{ rotation, offset }` expressed in the parent point frame: `q_C = q_pp ⊗ q_x ⊗ conj(q_cm)`, `t_C = p_pp + R(q_pp)·o − R(q_C)·p_cm`.

**Assembly API** (`createAssembly({root?})`): `setRoot`, `attach(parentId, point, spec, {childPoint?, rotation?, offset?})`, `attachAssembly`, `detach(id) → {assembly, placement}`, `updatePlacement`, `setMassProperties`, `invalidateMass`, `transformOf`, `pointPosition`, `parentOf/childrenOf/subtreeIds`, `validate()`, `massProperties()`. Part spec: `{ id, kind, name?, capabilities?, attach?: {name:{position, orientation?, accepts?}}, massProperties: props | () => props }`. Ids are caller-supplied strings (no `/`, no surrounding whitespace), unique per assembly, preserved by detach/re-attach. One child per attach point. `accepts` = kinds allowed on the other side; omitted = any.

**Mass properties.** `assembly.massProperties()` → `{ status: 'ok'|'empty'|'massless', mass, centerOfMass, inertia (about COM, root frame, 3×3 row-major), inertiaAboutOrigin, principalMoments }`; empty/massless → mass 0 and `null` fields. Invalid mass/inertia throws `MassPropertiesError` (codes: invalid_mass, invalid_centroid, non_finite_inertia, asymmetric_inertia, negative_inertia, triangle_violation, inertia_without_mass, bad_sector, bad_properties). Accepted local forms: existing axisymmetric `{mass, centroidZ, inertia:{Ixx,Iyy?,Izz}}` (+Z axis, about own COM; tank datum z=0 aft), or full `{mass, centroid, inertiaMatrix|inertia}`.

**Cache.** Per-node `local` + subtree `aggregate`; every mutation through the assembly clears the node's ancestors and the root result. Static parts are validated at creation. Dynamic parts (function providers) are re-evaluated only after `part.invalidateMass()` / `assembly.invalidateMass(id)` — a state change without that call is deliberately not seen. S08b must call it whenever propellant mass changes.

**Sector contract (fairing half).** `sector.fraction` of a 360° ring is centred on part +X (spans ±π·f about +Z); the instance placement rotation decides the side. Reported `{mass, centroidZ, inertia}` are read as the sector about the axis point (0,0,centroidZ), which is what structures.js already reports. COM x = (sin πf/πf)·r̄. Defaults r̄ = √(Izz/m), q = 0 are exact for a cylinder and approximate for an ogive; exact `meanRadius`/`radialZMoment` can be passed. `structureMassProperties(part)` adds the descriptor from `params.ringFraction`.

## 4. Open issues to add
- S08a: for `f9b5-fairing-half` (ogive + cylinder) the sector uses the constant-radius defaults (r̄ = rms radius, q = 0), so the off-axis COM x and the Ixz product are approximate (test shows a few-percent-level difference on a strongly tapered shell). Fix needs structures.js to report exact `meanRadius`/`radialZMoment` from its shell shapes (not changed here; structures.js lines 1-88, 240-285 and the geometry.js shell classes would be needed).
- S08a: subsystem items in structures.js (separation hardware, blankets) are modelled as full rings scaled with the shell; they are therefore treated as part of the sector. Real hardware (latches at one azimuth) is not modelled.
- S08a: sector inertia input must be axisymmetric (Iyy == Ixx); exact for any fraction with the symmetric-about-+X convention.
- S08a: only one child per attach point; multiple identical children (e.g. 9 engines) need separate named points. Layout data from S07 is not wired to attach points yet (S10).
- S08a: no mass-model check that a part's declared attach points lie inside its geometry.
- S08a: src/vehicle/ imports only config/ and math/ (no parts/); callers (S10) adapt built parts through `massProperties` specs. Plan §4.1 file list should add `vehicle/assembly.js`, `vehicle/massprops.js`.
- S08a: `tolerance.relative` from constants.js is used for inertia validity (symmetry, PSD, triangle inequality); the scratch stub used 1e-9. Behaviour was also checked at 1e-12 and 1e-6.
