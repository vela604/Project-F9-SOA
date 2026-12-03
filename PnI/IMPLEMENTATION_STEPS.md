# IMPLEMENTATION_STEPS — Milestone M1 (Simulator)

How to use: see `PnI/PROTOCOL.md`. In short: from the repository root, run
`node PnI/tools/bundle.mjs S08a --strip`, then upload the generated
`_bundle/S08a-V<n>__*` files and its `PROMPT.md`. Each step is sized to finish
in **one chat session**. If a step is too big for your remaining limit, split it as `S08a / S08b`
at a green checkpoint and note it in `STATE.md`.

Conventions: every step ends with (1) tests green, (2) `STATE.md` note, (3) updated docs if a
contract changed. Sizes: **S** ≈ small, **M** ≈ medium, **L** ≈ large (consider splitting).
`ref:` = file from the OLD 2D repo, **data/real-world numbers only, never structure**.

Context-block syntax (parsed by `PnI/tools/bundle.mjs`; `file:`/`glob:` paths are relative to the repo `Project-F9-SOA/`):
`doc: path[#1,2]` plan sections · `file: path[:a-b]` · `glob: dir/**/*.js` · `ref: path[:a-b]` (old repo).

---

## S01 — Repo skeleton, constants, tooling  [S]

**Goal:** empty-but-correct project with the single-source-of-truth config and the tooling.
**Deliver:** `package.json` (scripts: `serve`, `test`, `bundle`, `check`), `tools/serve.mjs` (static
server, Node builtins only), `src/config/constants.js` (SIM_HZ, DT, GUIDANCE_HZ, G0, WGS84, J2, ω,
GM, tick helpers), `src/config/units.js`, `tools/check-constants.mjs`, `tools/check-boundaries.mjs`,
tiny test runner (`tests/run.mjs`, no deps). (Planning files and `bundle.mjs` stay in `PnI/`, not in the repo.)
**Done when:** `npm test` green; changing `SIM_HZ` to 100 changes `DT` and `GUIDANCE_EVERY_N_TICKS`
and nothing else; check-constants fails on a planted literal `9.80665`.
```context
doc: PROJECT-F9_3D_PLAN.md#1,2,4,10
doc: PROTOCOL.md
```

## S02 — Math library  [M]

**Deliver:** `vec3`, `quat`, `mat3` (allocation-light, in-place variants), `integrators` (RK4 generic,
semi-implicit helpers), `interp` (1D/2D table lookup with clamp + bilinear), seeded `prng`
(mulberry32 + Gaussian), `stats`. Full unit tests incl. quaternion edge cases.
**Done when:** tests green; quaternion renormalise drift test over 1e6 steps < 1e-12; a determinism
test hashes results identically twice.
```context
doc: PROJECT-F9_3D_PLAN.md#2,4
file: src/config/constants.js
```

## S03 — Frames & Earth model  [M]

**Deliver:** `frames.js` (ECI↔ECEF with Earth-rotation angle from tick time, velocity transforms with
ω×r, geodetic↔ECEF, ENU basis, site frames), `world/earth.js` (WGS84), `world/gravity.js`
(central + J2, acceleration function), round-trip tests, known-value tests (e.g. equatorial
circular-orbit speed/period, geodetic round-trip < 1 mm).
```context
doc: PROJECT-F9_3D_PLAN.md#4,6
file: src/config/constants.js
glob: src/math/*.js
```

## S04 — Atmosphere (US76), wind, ephemeris, sites registry  [M]

**Deliver:** `atmosphere-us76.js` (T, p, ρ, a, μ vs geometric altitude; documented extrapolation
beyond table), `wind.js` (profile + seeded gusts, modes), `ephemeris.js` (sun & moon low-precision
direction/distance from tick time), `sites.js` + `data/sites.json` (real-location-inspired base:
3 launch sites, 2–3 landing zones, droneship spawn, ocean area), tests vs published US76 values at
0, 11, 20, 32, 47, 86 km.
```context
doc: PROJECT-F9_3D_PLAN.md#6,8
file: src/config/constants.js
file: src/config/units.js
file: src/math/vec3.js
file: src/math/mat3.js
file: src/math/interp.js
file: src/math/prng.js
file: src/frames/frames.js
file: src/frames/ellipsoid.js
file: src/world/earth.js
file: package.json
file: tests/harness.mjs
file: tests/run.mjs
file: tests/math/approx.mjs
file: tests/config/constants.test.mjs
file: tools/lib/files.mjs
```

## S05 — Parts registry, schema, materials, propellants  [M]

**Deliver:** `parts/registry.js` (register/get/validate), `schema.js` (param schema with unit/min/max,
validation errors readable), `materials.js` (density, yield/allowable strength, specific heat,
emissivity, melting/limit temp; Al-Li, carbon composite, titanium Ti-6Al-4V, stainless 304L,
Inconel-class, heat-shield tile), `propellants.js` (fuel + oxidizer densities, O/F ratio, RP-1/LOX,
RP-1/LOX chilled, CH4/LOX, N2 cold gas, hydrazine-class placeholder).
**Done when:** invalid part definitions rejected with clear messages; no `if (id === ...)` anywhere.
```context
doc: PROJECT-F9_3D_PLAN.md#2,4,5,13
file: src/config/constants.js
file: src/config/units.js
file: package.json
file: tests/harness.mjs
file: tests/run.mjs
file: tests/helpers.mjs
file: tests/math/approx.mjs
file: tools/lib/files.mjs
file: tools/lib/js-lex.mjs
file: tools/check-constants.mjs
file: tools/check-boundaries.mjs
ref: js/componentLibrary.js:640-760
```

## S06 — Structures, tanks & the 3-layer mass model  [L → split S06a tanks, S06b structures]

**Deliver:** geometry primitives (cylinder, cone, ogive, dome, ring, lattice) with volume/area/
inertia helpers; `tanks.js` (wall thickness from pressure/radius/allowable, domes, baffles, ullage,
per-tank propellant masses); `structures.js` (skirts, interstage, fairing halves, adapters, legs);
mass layers 1–3 from plan §5 with `massOverrideKg`, per-part `massReport()`.
**Done when:** `tests/mass-report.mjs` prints physical vs published for F9B5 booster/stage/fairing
(published values recorded with sources in the data files) and every shipped part reports its layers.
```context
doc: PROJECT-F9_3D_PLAN.md#4,5
glob: src/parts/*.js
file: src/config/constants.js
ref: js/componentLibrary.js:1-60
```

## S07 — Engines, actuators, layouts  [M]

**Deliver:** `engines.js` (Ve_vac, Ae, ṁ max, throttle limits & rate, startup/shutdown transients,
re-ignition counts, TWR-derived mass or measured), `actuators.js` (one rate+accel-limited model:
gimbal, fins, flaps, legs, valves), **multi-ring 3D engine layouts** (octaweb, 3-ring Raptor 3/10/20,
3+3 ship), data for Merlin 1D+, MVac, RCS thrusters (cold gas) with real-number sources.
**Done when:** thrust at sea level/vacuum matches datasheet within 1 %; actuator step-response tests.
```context
file: src/config/constants.js:60-70
file: src/config/constants.js:100-120
file: src/config/constants.js:220-255
file: src/parts/schema.js:91-118
file: src/parts/schema.js:120-302
file: src/parts/provenance.js
file: src/parts/actuators.js
file: src/parts/engine-data.js
file: src/parts/engines.js
file: src/parts/engine-layouts.js
file: tests/harness.mjs
file: package.json
```

## S08a — Vehicle assembly and mass properties

**Scope:** Implement the vehicle assembly tree and physically correct assembly mass properties. Feed-system implementation is explicitly excluded and belongs to S08b.

**Deliverables**
- `src/vehicle/assembly.js`
- `src/vehicle/massprops.js`
- Focused tests under `tests/vehicle/`

**Assembly contract**
- Represent a vehicle as a tree of stable-ID part instances.
- Parent-child relationships use named attach points and validated attachment compatibility.
- Do not use array positions as persistent identities.
- Support assembly construction, attachment, validation, and subtree detachment.
- Detaching a subtree removes it from the original assembly while preserving the detached subtree's internal hierarchy and identity.
- Define and test the transform convention used to place each child relative to its parent.
- Do not create a simulation Body or implement inherited detached-body velocity/momentum here; that belongs to later simulation integration.

**Mass-properties contract**
- Derive total mass, centre of mass, and the complete 3D inertia tensor from the assembly tree.
- Transform each part's local inertia tensor into the assembly frame using its orientation (`R I Rᵀ`), then apply the full parallel-axis theorem.
- Do not combine only scalar `Ixx/Iyy/Izz` values while ignoring part rotation or off-diagonal tensor terms.
- Respect existing local-axis conventions in structures and tanks.
- Handle empty assemblies, invalid mass properties, and physically invalid inertia results explicitly.
- Define cache invalidation for tree mutations, attachment/detachment, and any mass-property-changing part state.
- Correctly represent asymmetric part centroids. In particular, do not treat `f9b5-fairing-half` as a centred full ring: establish the smallest justified local-centroid contract change and cover it with tests.
- A detached subtree must no longer contribute to the original assembly's mass, COM, or inertia.

**Acceptance tests**
- Attachment changes assembly mass properties correctly.
- Detaching a subtree removes its contribution from the original assembly.
- Rotated parts produce correctly rotated inertia tensors.
- Parallel-axis contributions are correct in 3D.
- Inertia remains physically valid and positive definite for valid test assemblies.
- Cache results are refreshed after every relevant mutation.
- Asymmetric fairing-half centroid handling is tested.
- Run `npm test` and `npm run check`.

**Out of scope**
- Tank-to-engine routing, propellant allocation, O/F operation, crossfeed, fuel loading, and starvation behaviour. These are S08b.
- Detached simulation-body creation and inherited velocity/momentum. These belong to later simulation integration.

**Context**
```context
doc: PROJECT-F9_3D_PLAN.md#2,4.3,5
file: src/parts/registry.js
file: src/parts/schema.js:91-118
file: src/parts/schema.js:500-650
file: src/parts/structures.js:89-240
file: src/parts/structures.js:285-370
file: src/parts/tanks.js:1-35
file: src/parts/tanks.js:953-1058
file: src/math/geometry.js:457-565
file: src/math/mat3.js:1-112
file: src/math/mat3.js:173-258
file: src/math/quat.js:118-180
file: src/math/quat.js:298-313
file: data/parts/f9b5-structures.json:1-52
file: tests/harness.mjs
file: tests/run.mjs
file: tests/parts/structures.test.mjs:1-45
file: tests/parts/structures.test.mjs:245-260
file: tests/parts/tanks.test.mjs:218-239
file: tests/math/geometry.test.mjs:184-201
file: tests/math/geometry.test.mjs:272-288
file: package.json
```

## S08b — Propellant feed system

**Scope:** Implement per-tank propellant feed routing and engine propellant allocation on top of the accepted S08a assembly and mass-properties contracts.

**Deliverables**
- `src/vehicle/feed.js`
- Focused feed-system tests under `tests/vehicle/`

**Feed-system contract**
- Propellant is owned by individual tanks. There is no global propellant pool.
- Model explicit tank-to-engine feed routes using stable tank and engine identities.
- Validate propellant compatibility and the required fuel/oxidizer combination for each engine.
- Support engine propellant demand and allocation using the engine's required mixture ratio.
- Prevent negative tank masses and make starvation behaviour explicit and deterministic.
- Crossfeed is an explicit capability and remains disabled by default. Do not silently connect tanks across cores.
- Define `fuel.load` semantics for master loading and per-tank percentage loading; validate inputs and prevent overfilling.
- Use existing tank-state and tank-mass-property APIs rather than duplicating tank physics.
- Propellant mass changes must invalidate or refresh the S08a mass-properties result.
- Keep the feed system independent of DOM and rendering.

**Acceptance tests**
- Correct tank-to-engine routing and propellant compatibility.
- Correct fuel/oxidizer allocation and mixture-ratio behaviour.
- Deterministic starvation handling without negative tank masses.
- Crossfeed disabled by default and only available through explicit valid routes.
- Master and per-tank fuel loading behave as specified.
- Propellant consumption updates assembly mass, COM, and inertia.
- Invalid routes and invalid loading inputs fail explicitly.
- Run `npm test` and `npm run check`.

**Dependencies**
- S08a assembly and mass-properties contracts must be completed and accepted before S08b integration.
- Do not duplicate or bypass the assembly/mass-properties ownership model.

**Context**
```context
doc: PROJECT-F9_3D_PLAN.md#2,4
file: src/vehicle/assembly.js:111-145
file: src/vehicle/assembly.js:147-180
file: src/vehicle/assembly.js:293-309
file: src/vehicle/assembly.js:391-396
file: src/vehicle/massprops.js:18-52
file: src/vehicle/massprops.js:327-388
file: src/parts/tanks.js:862-1058
file: src/parts/engines.js:82-110
file: src/parts/engines.js:213-362
file: src/parts/engines.js:438-559
file: src/parts/engine-data.js:100-130
file: src/parts/engine-data.js:546-580
file: src/parts/engine-data.js:672-700
file: src/parts/engine-data.js:736-747
file: src/parts/propellants.js:1-48
file: src/parts/propellants.js:130-188
file: src/parts/propellants.js:190-480
file: src/parts/propellants.js:590-677
file: tests/harness.mjs
file: tests/run.mjs
file: package.json
```

## S09 — Aero surfaces, body aero, heating  [L]

**Deliver:** `aero-surfaces.js` (cylinder, nose/ogive, flare, grid fin, flap, leg, fairing half,
generic plate; tables over Mach/alpha/deflection), `vehicle/aero.js` (sum forces/moments at each
surface CP; total CP/Cd derived), `thermal.js` (stagnation heating, surface temperature node,
material limits), starter coefficient data with sources/uncertainty notes.
**Acceptance:** attaching/removing legs or fins changes drag/CP with no other edits; zero-alpha drag and
static pitch-stability sanity tests use an explicit CG and verify restoring/destabilising moment signs;
coefficient continuity is checked within supported Mach regimes only. The deliberate Mach 0.3–5 evidence
gap is not interpolated or treated as a continuity requirement. Planar zero-sideslip limitations and declared
Reynolds ranges must be reflected in per-surface and aggregate evidence-validity flags. Thermal tests must
retain explicit property/evidence safeguards and must not invent cooling, conduction or ablation.
```context
doc: PROJECT-F9_3D_PLAN.md#4,6,12,13
file: src/vehicle/assembly.js
file: src/parts/registry.js
file: src/parts/materials.js:1-137
file: src/parts/materials.js:165-210
file: src/parts/materials.js:265-325
file: src/parts/materials.js:639-663
file: src/world/atmosphere-us76.js
file: src/config/constants.js
file: src/math/vec3.js
file: src/math/quat.js:153-180
file: src/math/interp.js
file: src/math/geometry.js:297-465
file: data/parts/f9b5-structures.json
file: tests/harness.mjs
file: tests/vehicle/assembly.test.mjs:1-100
file: tests/parts/materials.test.mjs:1-80
file: package.json
```

## S10 — Vehicle data & stack builder (F9B5, FH, legacy)  [M]

**Deliver:** JSON data for Falcon 9 Block 5 (booster, interstage, stage 2, fairing, payload adapter,
legs, grid fins, RCS), **Falcon Heavy** (core + 2 side boosters with nose cones/radial attach),
legacy rocket, `stack-builder.js` (builds assembly trees from a stack description incl. radial
children), report: mass/COM/inertia/TWR/Δv summary for each vehicle.
**Done when:** F9B5 and FH build with no special-case code; `mass-report` within agreed tolerances.
```context
doc: PROJECT-F9_3D_PLAN.md#5,7,13
glob: src/vehicle/*.js
glob: src/parts/*.js
glob: src/data/**/*.json
ref: js/componentLibrary.js:270-330
```

## S11 — Rigid-body core & force assembly  [L]

**Deliver:** `sim/state.js` (bodies Map by stable id), `sim/core.js` (documented tick order),
gravity+thrust+aero+wind forces at their points of application, torque from CP/engine positions,
integrator choice measured and recorded in the Decision Log, pad hold (zero relative motion) and
free-fall/atmospheric-drop tests, `runner-node.js` headless runner.
**Done when:** energy/angular-momentum drift tests in vacuum below threshold; drop test terminal
velocity ≈ analytic; determinism hash identical across two runs.
```context
doc: PROJECT-F9_3D_PLAN.md#2,4,10
glob: src/vehicle/*.js
glob: src/world/*.js
file: src/frames/frames.js
glob: src/math/*.js
```

## S12 — Command bus, events, recorder, ascent under script  [M]

**Deliver:** `bus.js` (typed, tick-stamped, source-tagged commands + validation), `events.js`,
`recorder.js` (telemetry channel registry), clamp release & liftoff, open-loop ascent script
(throttle, pitch program via commands), CSV/JSON export of channels.
**Done when:** scripted ascent reaches staging conditions headless in Node; replay from command log
is bit-identical.
```context
doc: PROJECT-F9_3D_PLAN.md#4.8,4,10
glob: src/sim/*.js
```

## S13 — Staging, multi-body, FH separation, fairing  [M]

**Deliver:** `separation.js` (subtree detach → new body, inherited state, separation impulse with
data hooks for pushers), fairing halves as separate bodies, FH side-booster separation,
per-body forces/aero, `selfchecks.js` (mass conservation, quaternion norm, NaN guard, tank ≥ 0).
**Done when:** F9 and FH scripted ascents through all separations pass selfchecks; momentum
conserved at every separation within tolerance.
```context
doc: PROJECT-F9_3D_PLAN.md#4.3,4.9,7,13
glob: src/sim/*.js
glob: src/vehicle/*.js
```

## S14 — Landing hardware: legs, grid fins, RCS, ground contact, ocean/droneship  [L → S14a contact, S14b actuators]

**Deliver:** ground contact model (spring-damper per leg point, friction), legs deploy actuators,
grid fin control in 3D (per-fin), RCS firing in 3D, pad and ocean surface contact, droneship as a
ground asset (static first), crash/tip-over detection.
**Done when:** a scripted/cheated booster drop onto pad settles upright; legs-up impact reports
failure; fins/RCS produce expected torque directions (unit tests).
```context
doc: PROJECT-F9_3D_PLAN.md#4,6,8
glob: src/sim/*.js
glob: src/parts/*.js
file: src/world/sites.js
```

## S15 — Snapshots, replay, cheat, fast-forward, scenarios  [M]

**Deliver:** `snapshot.js` (serialise/restore full state), `cheat.js` (set any state, run flagged
`cheated`), `fastforward.js` (headless loop in a Worker with to-T+/+X s/stop-at-event, emits
low-rate state for planet view), `scenarios.js` (pad, mid-ascent, apogee, entry interface, orbit,
landing approach), time-scale API.
**Done when:** quicksave → quickload continues bit-identically; fast-forward result equals live run;
cheat sets the flag and logs the event.
```context
doc: PROJECT-F9_3D_PLAN.md#4.9,10
glob: src/sim/*.js
```

## S16 — Render core (Three.js)  [L → S16a scene+mesh, S16b Earth/sky]

**Deliver:** scene with **floating origin**, vehicle mesh built procedurally from the part tree,
body-follow, plume FX stub, Earth sphere with atmosphere shader & texture hooks, sky, sun & moon from
ephemeris, ocean plane, quality presets (resolution scale/shadows/FX).
**Done when:** F9B5 on the pad renders at 60 fps on a mid phone at "low" preset; staging spawns
separate meshes.
```context
doc: PROJECT-F9_3D_PLAN.md#9.3,9,4.3
glob: src/sim/*.js
file: src/world/ephemeris.js
file: src/frames/frames.js
```

## S17 — Cameras, local view, planet view  [M]

**Deliver:** camera rig registry (chase, pad, booster-follow, onboard, ground tracking, droneship,
orbit, free, cinematic), Local view (limited zoom), Planet view (any zoom, arrows, trails),
**two-body osculating orbit** from (r,v) via Kepler elements (ellipse/hyperbola, atmosphere/ground
intersection markers), planet view updating during fast-forward.
```context
doc: PROJECT-F9_3D_PLAN.md#9,6
glob: src/render/**/*.js
file: src/frames/frames.js
```

## S18 — Full-control UI framework & command panels  [L → S18a framework, S18b panels]

**Deliver:** panel registry (dock/float/collapse/hide/reorder), saveable/exportable layouts,
workspace presets (Ascent, Staging, Landing, Orbit, Debug), **phone layout** (tab bar + sheets),
dark mission-control theme, command deck panels (throttle, gimbal, ignite, staging, fairing, legs,
fins, RCS), **fueling panel** (master % + per-tank), environment panel, time controls, cheat panel.
```context
doc: PROJECT-F9_3D_PLAN.md#9.2,4.8,4.9
glob: src/ui/**/*.js
file: src/sim/bus.js
```

## S19 — Telemetry, graphs, multi-body cards, event timeline  [M]

**Deliver:** telemetry number panels and graph panel on the channel registry, per-body cards
(auto-open on separation, focus/follow/camera), event timeline, CSV export, glossary panel.
```context
doc: PROJECT-F9_3D_PLAN.md#9.2,4.8
glob: src/ui/**/*.js
file: src/sim/recorder.js
file: src/sim/events.js
```

## S20 — Fleet pages  [L → S20a parts editor, S20b stacks/payloads/missions]

**Deliver:** fleet page with slides: family parts editor (schema-driven forms generated from
`parameterSchema`), stack builder (tree incl. radial boosters), payloads, missions
(stack+payload+site+target) → "Fly this" loads sim-full; JSON export/import.
```context
doc: PROJECT-F9_3D_PLAN.md#9.1,4.3
glob: src/ui/pages/*.html
file: src/parts/registry.js
file: src/vehicle/stack-builder.js
```

## S21 — Base scenery & sim-minimal  [M]

**Deliver:** launch sites, landing zones, ocean and showoff vehicles (togglable), `sim-minimal.html`
(dark, SpaceX-style, minimal telemetry, cinematic cameras, resolution options).
```context
doc: PROJECT-F9_3D_PLAN.md#8,9
file: src/world/sites.js
glob: src/render/**/*.js
```

## S22 — Validation & polish (M1 exit)  [M]

**Deliver:** reference-run suite for F9B5 and FH (mass table, thrust, max-Q timing, staging
timeline, landing hardware sanity), tuning of per-part calibration residuals, performance pass,
documentation refresh (`PLAN` + `STATE`), tag `m1-complete`.
**Done when:** user manual-flies F9B5 and FH end-to-end and signs off.
```context
doc: PROJECT-F9_3D_PLAN.md#10,12
doc: STATE.md
glob: tests/reference/*.mjs
```

---

# Later milestones (outline only — chunked when M1 is done)

**M2 GNC:** sensor layer (IMU/GPS/baro/gauges + rates + latency) → onboard model + EKF library
(`predict-to-event`, `predict-impact`, masks) → guidance blocks (ascent, staging, boostback, entry,
landing burn, orbit insertion) → ideal then noisy runs. Reference for sensor figures:
`ref: js/simJs/guidance/imu.js:60-95`.
**M3 Atlas-Prism:** headless batch evaluator on the onboard model, integer-lattice search engines,
determinism checks, mission planner engines for F9/FH.
**M4 Starship:** CH4/LOX parts, Raptor layouts, flaps, heat-shield, catch tower, ship/booster GNC.
**M5 Dragon:** capsule parts, RCS/Draco, docking sensors, ISS rendezvous GNC.
