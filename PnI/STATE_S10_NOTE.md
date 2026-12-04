# S10 change note (paste into `PnI/STATE.md` → Change log, newest on top; set S10 status to "done — pending local test run")

### 2026-12-04 · S10 · by Claude (Sonnet 5.5)
Did: vehicle data (F9B5, FH, legacy) + generic stack builder (templates, radial attachments, engine layouts → engine parts, tank barrel sizing from propellant load) + vehicle report (mass/COM/inertia/TWR/Δv) + tests.
Files: data/vehicles/f9-vehicles.json, src/vehicle/stack-builder.js, src/vehicle/vehicle-report.js, tests/vehicle/vehicle-data.mjs, tests/vehicle/stack-builder.test.mjs, tests/vehicle-report.mjs
Contracts: new (Plan §7 data schema, documented in the stack-builder.js header). Frames: parts along +Z, z=0 aft; azimuth about +Z from +X; engine layout (x,y,z) → part (X=y, Y=z, Z=datumZ+x). Part capabilities added: `stage` (tag), `propellantTank` ({tank, masses, state}), `thruster`/`resolvedEngine`/`engineSlot`, `rcsLayout`, `aeroSurface` (grid fins).
Tests: NOT RUN. The sandbox had no repo, only the uploaded excerpts. Only `node --check` (syntax) passed on every file. Please run `npm test`, `npm run check` and `node tests/vehicle-report.mjs`, and paste failures back.
Next: S11 rigid-body core. Needs: output of `node PnI/tools/bundle.mjs S11 --list` (+ `--extra src/vehicle/stack-builder.js,src/vehicle/vehicle-report.js`).
Notes/risks: see Open issues below.

## Open issues (add under STATE.md → Open issues)
- Unverified API assumptions (excerpts did not show them): `propellant.mixtureRatio.value` and `propellant.fuel|oxidizer.densityKgM3.value` are plain numbers; `tank.geometry.inner.zMin/zMax` exist; `structure.params.length | cylinderLength + ogiveLength` give the part length; a half-ring sector is centred on +X (second fairing half is rotated 180°); `fh-nose-cone` (monocoque ogiveCylinder, defined in the vehicle data file) is accepted by buildStructure; `subsystemOverridesKg` key "thrust structure (octaweb)" matches the skirt subsystem name.
- Merlin O/F: propellants.js (Merlin EIA value) vs engine-data.js (O/F unknown) still to be reconciled (S08 note). The builder uses the propellant record to split each stage load into fuel and oxidizer.
- `capabilities.propellantTank` is S10's own holder; S08b's feed system may expect another shape. Reconcile when the feed system is wired into a vehicle (S12/S13).
- Assumptions that are labelled `assumption` in the data: engine envelopes, datumZ, leg hinge height, grid-fin mass/area/solidity, RCS pack mass, tank dome height/MEOP/fill, side-booster spacing 3.8 m, FH core consumes 55 % of its propellant in the booster burn (throttle profile NOT modelled), reference payload 15 t.
- Δv is ideal vacuum Δv (no gravity/drag/steering loss); sanity targets are loose (mass ±15 %, height ±10 %, SL thrust ±3 %, total Δv ±30 %). No published dry masses exist (see S06), so dry mass is not checked.
- MVac dry mass uses the legacy TWR (acceptLegacy: true, recorded in the data).
- `npm run check`: stack-builder.js contains structural literals (template depth 8, probe factor 2); if check-constants flags them, move them to constants.js.
