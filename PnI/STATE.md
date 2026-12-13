# STATE --- PROJECT-F9_3D

**Current milestone:** M1 (Simulator) — **100% COMPLETE (`m1-complete`)**
**Milestone M1 status:** CLEARED & COMPLETE — all S01–S22 steps delivered, audited and closed (tag `m1-complete`); next milestone M2 (Autonomous GNC) awaits user go-ahead.
**Current step:** `[M1-FIX-1]` — real-browser stabilization & 3D visual fix sprint (in progress; uncommitted for `[L18]` review + user visual verification). M2 is PAUSED until the three web pages boot with zero console errors in a real browser.
**Repository:** `Project-F9-SOA` (sibling of `PnI/`)
**Branch:** `project-z`
**Verified S09 code commit:** `35b069121f47101c80aae731c880454557cb0ae8` **2D reference repo:**
`Project-Falcon-9` --- requirements and real-world data only; never an
architecture template. **Planning files:** `PnI/`; generated bundles:
`_bundle/`.

## Step status

  Step   Title                                            Status
  ------ ------------------------------------------------ --------
  S01    Repo skeleton, constants, tooling                done
  S02    Math library                                     done
  S03    Frames & Earth model                             done
  S04    Atmosphere, wind, ephemeris, sites               done
  S05    Parts registry, materials, propellants           done
  S06    Structures, tanks, 3-layer mass                  done
  S07    Engines, actuators, layouts                      done
  S08a   Vehicle assembly and mass properties             done
  S08b   Propellant feed system and fueling               done
  S08    Assembly, massprops, feed (combined milestone)   done
  S09    Aero surfaces, heating                           done
  S10    Vehicle data & stack builder                     done
  S11    Rigid-body core                                  done
  S12    Bus, events, recorder, scripted ascent           done
  S13    Staging, multi-body, FH separation, fairing      done
  S14    Landing hardware & contact                       done
  S15    Snapshots, cheat, fast-forward, scenarios        done
  S16    Render core                                      done
  S17    Cameras, local & planet view                     done
  S18    Full-control UI framework                        done
  S19    Telemetry, graphs, body cards, timeline, glossary   done
  S20    Fleet pages                                      done
  S21    Base scenery & sim-minimal                      done
  S22    Validation & M1 exit                             done

Status values: `todo` · `in-progress` · `done` · `blocked`.

**Milestone M1 (Simulator):** 100% COMPLETE (`m1-complete`) — S01–S22 all delivered and audited
(`[L16]` CLEAR AND OUT, `[L17]` CLEAR AND OUT, `G23` CLEAR AND OUT).

### Substatus

-   **S05:** S05-A schema, S05-B registry, S05-C materials, S05-D
    propellants and final integration review accepted.
-   **S06:** S06a geometry/tank work and audit complete; S06b structures
    and mass reporting integrated. S06 accepted as done.
-   **S07:** engine data/performance, actuator model, engine layouts,
    RCS reference model and validation contracts complete. Final code
    commit pushed and locally verified.
-   **S08a:** assembly tree, stable part identities,
    attachment/detachment, transform convention and full 3D
    mass-properties integration completed. S08b was built on the
    accepted S08a APIs.
-   **S08b:** per-tank liquid bipropellant feed routing,
    demand/allocation, starvation, crossfeed controls, loading and
    mass-cache invalidation completed. Full acceptance suite is green.
    S08 is closed.
-   **S09:** Aero surfaces, vehicle aerodynamics and thermal
    implementation completed. Review corrections include planar
    spanwise-flow evidence validity, declared Reynolds-range assessment,
    aggregate evidence-validity flags and explicit static pitch-stability
    restoring/destabilising tests. The deliberate Mach 0.3–5 evidence
    gap remains unsupported and is not interpolated or represented as
    validated. S09 is closed as one milestone; it is not split into
    aero and thermal sub-milestones. User-reported final Termux
    verification: 661/661 tests passed, 0 failures, 45 test files;
    constants check 46 files/0 problems; boundaries check 41 files/
    0 problems; git diff --check passed. Code commit
    `35b069121f47101c80aae731c880454557cb0ae8` was successfully pushed
    to `origin/feature/s06b-structures`.


-   **S10:** Data-driven F9B5, Falcon Heavy (centre core plus two
    radial side boosters) and legacy vehicle implementation pushed in
    commit `af0ef0298b59030355bdd3dceb0a9212723b48ef`. The stack builder,
    vehicle report and tests are delivered, with stack extent using
    `tank.geometry.overallLength`. Full-suite verification now passes
    (S11 checkpoint below), so S10 is treated as done. The modelling
    assumptions and tolerance limits listed under S10 Open issues still
    apply.
-   **S11:** Rigid-body state, fixed-tick force assembly and integration
    are delivered: `sim/state.js`, `sim/core.js`, `sim/aero-binding.js`
    and the headless `sim/runner-node.js`. Gravity (central + J2), thrust
    at engine positions with lever-arm torque, co-rotating wind and the
    S09 vehicle aero model are assembled once per tick at the
    start-of-tick state. Translation uses kick-drift-kick (velocity
    Verlet); rotation uses RK4 on `(q, ω)` with quaternion
    renormalisation. A pad-hold constraint pins a body to a site with
    exactly zero motion relative to the rotating ground. Integrator
    choice is recorded as Plan decision D-S11-1 from
    `tools/measure-integrators.mjs`. S11 tests cover vacuum energy and
    angular-momentum drift, radial free fall, analytic terminal velocity
    in an atmospheric drop, pad hold, force/torque assembly, aero
    binding equivalence and determinism hashes. S11 is done.
-   **S13 post-review (G12–G14):** Shrouded aero surfaces are kept as
    `capabilities.shroudedAeroSurface` and promoted to an active surface
    when the shroud leaves (the detached piece root, and the fairing host
    plus its children after a fairing split). Each engine now steps with
    the ambient pressure of the body that currently owns its part, and a
    stage that re-ignites records a new `meco` instead of staying latched.
    The separated ascent is data-driven where S13 hard-coded it:
    `burns[].consumeFraction` sets the boost-phase throttle, side boosters
    also drop on their propellant reserve, and a burn lit at liftoff ends
    on its own propellant budget rather than the boost-phase staging gate.
    The FH separated ascent now performs a ~63 s core solo burn.
-   **S16:** Three.js render core delivered with injected `THREE`
    (zero top-level `three` imports): floating origin, quality presets,
    data-driven procedural vehicle meshes with staged multi-body
    spawning/rebuild/dispose, pressure-aware plumes/RCS puffs, WGS84
    Earth + GLSL atmosphere + seeded stars + ephemeris Sun/Moon + local
    ground patch, six debug overlays and a master engine. L8 audit fixes
    G19–G21 (Earth placed through the floating origin, plume/nozzle
    axes, staging plume reattachment, radial grid fins, gimbal axes and
    live quality propagation) are in. `tests/render/s16.test.mjs` 6/6;
    `web/s16-preview.html` is the interactive page.
-   **S17:** Nine-camera rig (`chase`, `pad`, `booster-follow`,
    `onboard`, `ground-tracking`, `droneship`, `orbit`, `free`,
    `cinematic`), local vs planet view with 8 m–50 km / 500 m–80,000 km
    zoom envelopes, and osculating two-body Kepler orbit lines with
    apoapsis/periapsis, atmosphere entry/exit, ground-impact markers,
    bounded ECI trails and a distance-scaled velocity arrow.
    `fastForward().onProgress` can call `planetView.recordSample(sim)`
    so trails stay populated during high-speed runs.
    `tests/render/s17.test.mjs` 5/5 against the shared THREE stub; S16
    stays 6/6 and the engine API remains backward compatible.
-   **S18:** Full mission-control UI framework: pure headless core
    (`panel-registry.js` with typed `UiError`, `layouts.js` with five
    workspace presets and JSON import/export, `controller.js` routing
    every manual action through `session.bus` as `source: 'manual'`),
    six panels (command deck, fueling, environment, time/snapshots,
    camera/view, cheat/scenario), dark `theme.css`, responsive
    `dom-shell.js` (desktop docks/floating windows + phone tab-bar and
    bottom sheet) and `web/sim-full.html`. Cheats only run through
    `src/sim/cheat.js`. `tests/ui/s18.test.mjs` 11/11 headless.
    S17 carryovers: droneships are now part of `groundSiteCandidates()`
    and `velocityArrow.setLength()` scales real Three.js arrows.
-   **S19:** Mission-control telemetry & analysis suite:
    `telemetry-store.js` (12 active-body channels over `session.recorder`,
    finite guards, body cards + watcher, timeline filtering),
    `graph-math.js` (windowed extraction, deterministic downsampling,
    flat-line bounds, viewport mapping) and `glossary-data.js`
    (16 searchable terms). Five new panels (telemetry, graphs, bodies,
    timeline, glossary), body-watcher auto-open on separation, recorder
    CSV/JSON export and a glossary search. `tests/ui/s19.test.mjs` 6/6
    headless (including a tiny DOM-stub `mountControlRoom` regression for
    the G22 append fixes); S18 stays 11/11.
-   **S20:** Fleet pages: `src/ui/fleet/part-editor.js` (schema-driven
    fields, unit validation, live mass/COM preview, shared `FleetError`),
    `stack-editor.js` (stack tree, immutable mutations, payload injection,
    live mass/TWR/Δv evaluation), `mission-store.js` (custom parts,
    vehicles, payloads and missions over the shipped catalogue, JSON
    export/import, versioned `f9soa.launch.v1` handoff and
    `createControllerFromHandoff`), `fleet-shell.js` (four-slide DOM shell:
    Parts Editor, Stack Builder, Payloads, Missions + "Fly This"),
    `fleet.css`, `web/fleet.html` and the `sim-full.html?launch=1` entry
    point (plus a `Fleet` link in the mission-control top bar).
    `tests/ui/s20.test.mjs` 9/9 headless, including a DOM-stub
    `mountFleetPage` regression; S18 stays 11/11 and S19 6/6.
-   **S21:** Base scenery & SpaceX-minimal page:
    `src/render/scenery.js` (data-driven launch pads with
    apron/pedestal/strongback/4 masts/tank farm/toggleable showoff
    Falcon, landing zones with painted target rings + X + floodlights,
    heading-aligned droneships with deck target/containers/blast shield;
    floating-origin placement, site-heading orientation and 150 km
    altitude culling) wired into `scene.js` (`scenery`,
    `setSceneryOptions`/`getSceneryOptions`, `scenerySites` in stats);
    `src/ui/minimal-shell.js` + `src/ui/minimal.css` +
    `web/sim-minimal.html` (full-bleed broadcast page: one-click Launch,
    seven cameras, quality, Local/Planet, scenery/showoff toggles, HUD
    collapse + restore, SPEED/ALTITUDE/T±clock/phase and six milestone
    pills; `?launch=1` handoff) and `Minimal` links in the control room
    and fleet pages. S20 carryover fixes: row clicks re-render through
    `renderSlide(...)` (no duplicate panels), `<select>` catalog ids stay
    strings and Save Part clones schema specs instead of overwriting
    them. `tests/render/s21.test.mjs` 5/5 headless; S16 6/6, S17 5/5,
    S20 9/9 stay green.
-   **S22 (Milestone M1 exit):** 1:1 photorealistic visual overhaul
    delivered: `src/render/textures.js` (procedural PBR hull with
    reentry soot + raceway + weld seams, carbon weave, realistic Earth
    with continents/bathymetry/desert belts/city lights and a cloud deck;
    `null` fallback headless), detail-tiered `vehicle-mesh.js` (twin
    raceways, Octaweb bulkhead + gussets + hold-down lugs, interstage
    pusher/actuator/RCS pods, telescopic A-frame carbon legs with pistons
    and footpads, perforated waffle grid fins + serrated teeth at
    high/ultra, parabolic Rao `LatheGeometry` Merlin 1D bells with
    turbopump ducts + cooling rings, data-driven MVac niobium extension
    with stiffening ribs, detailed fairing seams/ribs; Low keeps the exact
    1:1 silhouette), `plume.js` Mach-diamond shock nodes + nozzle glow +
    4.2× vacuum widening + orange→violet transition, `earth-sky.js`
    realistic Earth maps + rotating cloud sphere + Rayleigh/Mie
    terminator atmosphere shader, new `quality.js` detail knobs
    (`detailLevel`, `textureSize`, `earthTexWidth`, `clouds`,
    `machDiamonds`), `scene.js` detail-tier wiring, and the 2 S21 polish
    items (flush pedestal + 4 clamp arms; one-click Launch unpauses and
    STAGE SEP matches `stage-separate`). `tests/render/s22.test.mjs` 5/5
    (anatomy tiers, plumes, Earth, S21 polish, M1 end-to-end handoff →
    ignite → quicksave → quickload → NaN-free render). **Milestone M1
    (Simulator) is 100% complete (`m1-complete`) after `[L16]`/`[L17]`
    clearance; S22 + G23 committed and tagged.**
-   **S22 deliverable (locked, do not implement before S22):** see
    `### Locked S22 Deliverables` below.


### Locked S22 Deliverables

Per the user directive and the Gemini S17 blueprint, the following is a
**mandatory S22 deliverable**, deliberately not implemented during
S17–S21 so development and headless testing stay lightweight and fast:

-   **1:1 photorealistic Falcon 9 and high-fidelity Earth overhaul
    (Gemini-authored code in S22).**
    -   Replace the S16 placeholder primitives with a true 1:1
        real-life Falcon 9 visual model: realistic hull/stringers/
        raceways/thermal soot, interstage and pusher/grid-fin mounts,
        Octaweb plus detailed Merlin 1D / MVac engine bells and
        turbopump exhausts, telescopic carbon landing legs with A-frame
        and hydraulic pistons, perforated/serrated titanium grid fins,
        detailed fairing halves (seam/latches/acoustic geometry),
        realistic sea-level Mach-diamond and vacuum-expansion plumes,
        and a high-fidelity Earth (realistic textures, clouds,
        bathymetry, atmospheric scattering).
    -   Scaling: High/Ultra presets render near-photorealistic detail;
        Low preset preserves the exact 1:1 silhouette and structure
        with lightweight geometry/shaders.


### Previous S08 repository checkpoint (historical)

S08 final code checkpoint: - **HEAD:**
`1d8065350c814144829a0b1670a893732a058c7a` - **Branch:**
`feature/s06b-structures` - **Latest commit:**
`Fix feed test snapshot and throttle inputs` - **Latest commit URL:**
https://github.com/vela604/Project-F9-SOA/commit/1d8065350c814144829a0b1670a893732a058c7a -
Commit `1d80653` changes only `tests/vehicle/feed.test.mjs` (6
additions, 2 deletions); it fixes two test assumptions without changing
production code. - The preceding S08b production correction commit is
`5ca82d867bebb738bab2c976b887041f1467c9ad`
(`Fix feed mass invalidation and engine propellant identity`). - GitHub
comparison from S07 checkpoint
`3f65501cf50295f5f6faa655bde19e35a68309b3` to S08 HEAD reports 7 commits
ahead, 0 behind. The final one-file test correction is pushed. - GitHub
combined status returned no status entries and no push-triggered
workflow runs were found. Therefore the verification below is the user's
local Termux verification, not a claim of GitHub Actions CI.

User-reported final verification on the real Termux repository: -
`npm test`: **603/603 passed, 0 failures, 42 test files**. -
`npm run check`: `check-constants: OK (42 files, 0 problems)`. -
`npm run check`: `check-boundaries: OK (37 files, 0 problems)`. -
`git diff --check`: run in the final verification sequence with no
reported error. - Commit and push of `1d80653` succeeded; local
`git rev-parse HEAD` returned the exact SHA above. - After commit/push,
the user's `git status --short` showed only the following
pre-existing/unrelated local changes:
`M PnI/IMPLEMENTATION_STEPS.md    M PnI/PROJECT-F9_3D_PLAN.md    M PnI/PROTOCOL.md    M PnI/tools/bundle.mjs   ?? .gitignore   ?? .s07-backup-8c31843f/   ?? PnI/STATE_S08a_note.md`
These were not included in the S08 code commits. This replacement of
`PnI/STATE.md` will itself make that file modified until the user
deliberately commits it. Do not stage all changes or disturb the listed
files/backups.

### S09 final repository checkpoint — CLOSED

- **Branch:** `feature/s06b-structures`.
- **S09 code commit:** `35b069121f47101c80aae731c880454557cb0ae8`.
- **Commit title:** `Correct S09 aerodynamic evidence validity`.
- **Commit URL:** https://github.com/vela604/Project-F9-SOA/commit/35b069121f47101c80aae731c880454557cb0ae8
- **User-reported Termux tests:** 661/661 passed, 0 failures, 45 test files.
- **Repository checks:** constants 46 files/0 problems; boundaries 41 files/0 problems.
- **Patch validation:** `git diff --check` passed.
- **Git delivery:** code commit successfully pushed to `origin/feature/s06b-structures`.
- **Evidence limitations retained:** the deliberate Mach 0.3–5 gap is not bridged; planar sideslip and declared Reynolds-range limitations remain visible in evidence validity.
- **Closure decision:** S09 acceptance gates are satisfied by the reported local verification. S09 is officially marked done. This is the user's Termux verification, not a claim of GitHub Actions CI.

**Next step:** S10 — Vehicle data & stack builder (F9B5, Falcon Heavy and legacy vehicles). S10 has not yet started.


### S08a --- completed scope

**Implemented files** - `src/vehicle/assembly.js` -
`src/vehicle/massprops.js` - `tests/vehicle/assembly.test.mjs` -
`tests/vehicle/massprops.test.mjs` -
`tests/vehicle/massprops-parts.test.mjs` - `tests/vehicle/helpers.mjs`

**Assembly contract delivered** - Vehicle assembly is a tree of
stable-ID part instances. - Parent-child attachment uses named attach
points and validates compatibility. - Persistent identity is not based
on array positions. - Construction, attachment, validation and subtree
detachment are supported. - Detaching a subtree removes it from the
original assembly while preserving the detached subtree's internal
hierarchy and identity. - Child-to-parent transform convention is
defined and tested. - No simulation Body creation or inherited
detached-body velocity/momentum was added; those remain later simulation
integration work.

**Mass-properties contract delivered** - Total mass, centre of mass and
full 3D inertia tensor are derived from the assembly tree. - Local
inertia is rotated into the assembly frame and full parallel-axis
contributions are included. - Off-diagonal tensor terms and rotated part
orientations are handled. - Asymmetric centroids are supported; the
`f9b5-fairing-half` is not treated as a centred complete ring. -
Empty/invalid mass properties and physically invalid inertia are handled
explicitly. - Tree and mass-changing mutations invalidate cached
results. - Detached subtrees no longer contribute to the original
assembly's mass, COM or inertia.

**S08a boundary** - S08a does not create simulation bodies or calculate
inherited detached-body velocity/momentum. - Feed routing, propellant
allocation and fueling belong to S08b, not S08a.

### S08b --- completed scope

**Implemented files** - `src/vehicle/feed.js` -
`src/parts/engine-data.js` (machine-readable engine propellant
identity) - `tests/vehicle/feed.test.mjs` -
`tools/patch-engine-propellant-id.mjs` - S08a assembly/massprops APIs
and tests are consumed as dependencies; they were not bypassed.

**Feed ownership and routing** - Propellant remains owned by individual
tank instances; there is no global propellant pool. - Tank and engine
instances use caller-supplied stable IDs and explicit domains. - Routes
explicitly identify `tankId`, `engineId`, `component`, crossfeed flag
and priority. - Tank/engine propellant compatibility is checked by
machine-readable `propellantId`, never by parsing display labels. - Only
liquid bipropellant tanks/engines are accepted by this feed
implementation. Cold-gas/mono-propellant propulsion is outside this feed
model. - Cross-domain routing requires both system-level crossfeed
enablement and an explicit route-level `crossfeed: true`; crossfeed is
disabled by default. Crossfeed cannot be silently inferred from
proximity or matching propellant.

**Engine data and mixture ratio** - Engine catalog records now expose
machine-readable `propellantId` for supported liquid bipropellant
records: - Merlin 1D sea-level and vacuum: `rp1-lox`. - Raptor 3 2024
developmental sea-level/vacuum records and current V3 records:
`ch4-lox`. - A contradictory caller `propellantId` is rejected. -
Overall-engine O/F is sourced from the resolved engine record when
established, or requires an explicit caller override / explicit
propellant-reference opt-in. - Provenance is retained for caller
overrides and propellant-reference values. - Unknown O/F or unavailable
maximum mass flow is not guessed. In particular, current Raptor 3 V3
records intentionally retain unpublished performance quantities as
unknown; feed demand is refused when required flow/O/F data is not
established.

**Demand, allocation and starvation** - Engine demand is calculated from
mass-flow fraction, maximum mass flow and `dt`, then split into fuel and
oxidizer using the selected overall O/F. - Engine service order is
deterministic: priority descending, then engine ID ascending. - Tank
drain order is deterministic: route priority descending, then tank ID
ascending. - Starvation is a curtailed tick: both propellant components
are delivered at the same limiting fraction, preserving O/F; no negative
tank masses are permitted. - Starvation emits an explicit event and
shutdown request. The simulation layer remains responsible for applying
the engine shutdown state machine. - Unlisted engines are treated as off
for that tick; invalid engine states and incomplete routes fail
explicitly.

**Fuel loading** - `loadTank(id, fraction)` uses a normalized fraction
in `[0, 1]`, not a percentage. Values such as `50` are rejected, not
clamped or interpreted as 50%. - Per-tank loading derives full component
masses from the existing tank-state API; it does not duplicate tank
capacity/ullage physics. - Optional component selection and
`requireMatched` behaviour are supported. - `loadMaster(fraction)` loads
each connected route group to the O/F-consistent fraction of its routed
capacity, distributing component mass in proportion to tank capacity. -
A connected group with unknown or conflicting engine O/F is rejected
instead of guessed. - Unconnected tanks and un-routed components are
left unchanged and reported.

**Assembly mass-cache integration** - Propellant state changes use
existing tank-state and tank-mass-property APIs. - `massSource(tankId)`
supplies dynamic tank mass properties to an assembly part. - Every
issued mass source must be paired with `bindMassTarget`; `validate()`
reports `mass_target_unbound` if it is not. - Changed tank states are
prepared first. Mass invalidations are attempted in deterministic
tank-ID order. New tank states are published only if all invalidations
succeed. - If an invalidation fails, no tank state is swapped; this
prevents changed propellant state from remaining behind a stale assembly
mass cache. - The assembly mass, COM and inertia therefore refresh after
committed propellant consumption/loading.

**S08b acceptance and final verification** - Tank-to-engine routing and
propellant compatibility: covered by feed tests. - Fuel/oxidizer
allocation and O/F: covered by feed tests. - Deterministic starvation
and non-negative masses: covered by feed tests. - Crossfeed disabled by
default and explicit cross-domain opt-in: covered by feed tests. -
Master and per-tank loading: covered by feed tests. - Propellant
consumption/loading invalidates assembly mass properties: covered by
integration tests. - Invalid routes, engine data and loading inputs fail
explicitly: covered by feed tests. - Final full-repository Termux
result: `npm test` 603/603; constants 42 files/0 problems; boundaries 37
files/0 problems. - Two test-only corrections were made after the
initial 601/603 run: 1. Snapshot immutability now compares the old
frozen snapshot with its captured original value rather than assuming a
floating-point mass is represented as exactly `100`. 2. Determinism test
throttle samples are generated from the engine's actual `throttleMin`
through 1.0, so all test states are valid for the real engine
contract. - These corrections changed only
`tests/vehicle/feed.test.mjs`; no production logic was weakened to make
the tests pass.

## Open issues

### S10 --- modelling assumptions (verification closed at the S11 checkpoint)

-   Full repository verification passed at the S11 checkpoint:
    `npm test` 698/698 (50 files) and `npm run check` OK. The mass,
    height, thrust and ideal-vacuum Δv targets are exercised by the S10
    tests; height uses the exact external tank envelope.
-   Vehicle data explicitly labels assumptions: engine envelopes,
    engine datum Z, leg hinge height, grid-fin mass/area/solidity, RCS
    pack mass, tank dome heights/MEOP/fill, 3.8 m side-booster spacing,
    55% FH core propellant consumption during the initial burn, and
    15 t reference payload. The FH throttle profile is not modelled.
-   The builder uses the propellant catalogue mixture ratio to divide
    stage propellant load between fuel and oxidizer. Reconcile this with
    the engine-specific O/F ownership and provenance rules in S08b
    before vehicle feed integration.
-   S10's `capabilities.propellantTank` holder is not yet proven to be
    wired into the S08b feed API. Reconcile before feed integration.
-   The RCS layout is `generic-gn2-acs-reference`, not verified Falcon 9
    hardware. Its geometry and the vehicle RCS pack mass/placement are
    reference assumptions, not published vehicle data.
-   Merlin Vacuum dry mass uses the legacy TWR value with
    `acceptLegacy: true`. Vehicle sanity tolerances are deliberately
    broad: mass ±15%, height ±10%, sea-level thrust ±3%, ideal-vacuum
    Δv ±30%. Published dry-mass targets are unavailable.
-   If `npm run check` flags structural literals in the stack builder,
    resolve them through the project constants policy rather than
    weakening the checker.

### S11 --- rigid-body model limits and integration boundaries

-   Gravity-gradient torque and aerodynamic heating feedback on the rigid
    body are not modelled. Gravity acts at the COM with no torque.
-   Thrust is fixed along each engine's `+Z` axis; gimbal actuation
    belongs to S12/S13. The temporary `engineInput(bodyId, partId, tick)`
    throttle hook exists only until the S12 command bus.
-   Body mass and inertia are constant unless a caller mutates the
    assembly and invalidates it. Propellant draw/mass update is S08b/S12
    integration work, not part of the S11 tick.
-   The pad hold is a kinematic constraint for tests and pre-launch
    holds, not the S14 contact/ground model. It ignores all forces while
    active.
-   The S09 aero binding expects the S10 root-frame orientation (`+Z`
    toward the nose) and the body-frame air-relative velocity computed by
    `core.js`; it adds no physics of its own. Surface deflections are
    forwarded from an object or a context function for later actuators.
-   No actuator sub-stepping was needed at the locked 80 Hz rate: the
    measured KDK/RK4 drift is far below the S11 thresholds. Re-measure
    if `SIM_HZ` changes or stiffer contact/actuator models are added.
-   Above 86 km the atmosphere is the S04 isothermal extrapolation, not
    US76; the drag/drop tests deliberately stay in the tabulated range.

### S06 --- remaining engineering qualification limits

-   S06a tank models do not establish full pressure-vessel
    qualification. Buckling, knuckle bending, welds, fatigue,
    fracture/proof testing, temperature-corrected allowables, flat-plate
    edge moment/deflection, slosh and baffle loads remain outside the
    model. `wall.qualificationGaps` is authoritative; do not describe a
    tank as fully pressure-qualified.
-   S06b structures retain qualification gaps: shell buckling beyond
    supplied knockdown, joints/cut-outs/local load introduction,
    thermal/acoustic/dynamic load cases, and leg column
    buckling/hinge-lock sizing are not established.
-   S06a audit details and changed contracts remain in `S06a_AUDIT.md`.

### S07 --- documented data and geometry limitations

-   Super Heavy outer-ring lower-bound radius is about 4.159 m using the
    historical FAA 1.301 m exit diameter. The exit-circle extent is
    about 4.81 m, roughly 0.31 m beyond the 4.5 m hull radius. This
    remains a deliberate `hull_protrusion` warning, not a resolved fit.
-   Historical FAA exit diameter is an explicit layout geometry
    assumption; equivalence with current Raptor V3 is not established.
    Current V3 records intentionally keep exit diameter/area, vacuum
    exhaust velocity, maximum mass flow and several operating limits
    unknown.
-   Falcon 9 Octaweb outer radius (1.3 m), Starship Ship ring radii (0.9
    m / 2.3 m), and azimuth origins are estimates. Falcon 9
    all-nine-engine gimbal capability remains an assumption.
-   No Falcon Heavy 3-core engine layout is included; core-to-core
    placement belongs to the multi-body vehicle architecture.
-   The RCS layout is generic GN2 reference geometry, not Falcon 9
    hardware. Its 0.1 N nitrogen thruster is a laboratory reference;
    vehicle RCS thrust/count/positions are not established.
-   Merlin 1D sea-level Isp comparison retains a known 2.2% literature
    discrepancy. It is reported as a known discrepancy, not silently
    forced inside the 1% target.
-   Raptor 3 current V3 has nominal thrust figures in its datasheet, but
    no independent pressure-aware thrust calculation is claimed where
    the necessary performance inputs are unknown.
-   PWM in the RCS command helper is an ideal deterministic gate; valve
    lag, minimum impulse bit and pulse transients are not modelled.
    Direct force is per-thruster, not a vehicle-level wrench allocator.

### S08 --- limitations and integration boundaries

-   Feed is a headless library module; it does not own engine
    ignition/shutdown state transitions, simulation tick scheduling,
    physics integration, rendering or UI. It returns
    demand/allocation/starvation/shutdown-request data for the later
    simulation layer to consume.
-   Feed currently models liquid bipropellant only. Cold-gas RCS and
    other monopropellant systems require their own suitable
    propellant-delivery model; do not route them through this liquid O/F
    allocator.
-   A tank mass source must be paired with a mass invalidation target.
    This is deliberately validated rather than silently assuming the
    assembly has been wired.
-   Current Raptor 3 V3 performance gaps are intentionally preserved.
    The existence of a methane/LOX `propellantId` does not imply that
    its mass flow or O/F is known or that it can currently produce feed
    demand.
-   `loadTank` and `loadMaster` take normalized fractions `[0,1]`, not
    percent values. Keep UI/API labels explicit when a later fueling
    panel is implemented.
-   S08 does not implement detached simulation-body creation, staging,
    separation impulses, inherited velocities or momentum transfer.
    Those remain later simulation milestones.

### Earlier unresolved issues preserved from previous project states

-   S01: `DEFAULTS` values in constants.js are provisional. Physical
    values were typed from the named standards, not re-checked against
    source documents.
-   S01: Plan §4.1 does not list the `bundle` script (required by the
    step), `tools/lib/`, `tests/harness.mjs`, `tests/helpers.mjs`.
-   S01: boundary rules assumed where the plan is silent: ui may import
    render, not the reverse; render/ui may not import sensors/gnc/prism;
    gnc may import any `sensors/` file; core may not import packages;
    only `*-node.js` may import `node:`.
-   S01: boundary check covers direct imports in .js/.mjs only (no HTML
    inline scripts, no re-export chains; `sim/bus.js` must not re-export
    truth state).
-   S01: constants scan skips `tests/` and JSON data. A literal in
    `src/` equal to the current SIM_HZ or DT fails (e.g. 100 or 0.01 at
    100 Hz).
-   S01: tested on Node 22 only (`engines` says \>=18). `npm run bundle`
    tested against a stub, not the real bundle.mjs.
-   S01: `src/config/features.js` remains unassigned to an
    implementation step.
-   S02: Without renormalisation, 1e6 exact-exponential quaternion steps
    drift approximately 7e-12 (\>1e-12 target); the S11 core must call
    `quat.renormalize` every step.
-   S02: `prng.gaussian` uses Box-Muller (`Math.log`, `Math.cos`,
    `Math.sin`): bit-identical within one engine, but not guaranteed
    across engines/platforms.
-   S02: `quat.toEulerZYX` treats
    `cos(pitch) < DEFAULTS.tolerance.absolute` as gimbal lock (roll :=
    0; yaw takes the remaining rotation).
-   S02: `velocityVerlet` is for position-only forces;
    velocity-dependent thrust/aero should use `rk4`. Decide the
    integration strategy in S11 (Plan §4.7).
-   S02: `mat3.invert` uses a relative singularity threshold: \|det\|
    \<= tol \* maxAbs\^3.
-   S02 (deferred, do after S03, not blockers): `stats.quantile()` with
    Infinity endpoints; typed arrays exposed by interpolation tables are
    mutable; `Prng.setState()` does not validate malformed snapshots.
-   S03: ECI is a spin-axis-aligned inertial frame (+Z = rotation axis),
    with no precession, nutation or polar motion. Rotation phase theta =
    theta0 + omega\*SECONDS(tick), theta0 = 0 by default (ECI = ECEF at
    tick 0). S04's ephemeris must express Sun/Moon in this same frame
    and, if it uses a real date, choose theta0 for that epoch (pass it
    to `earthRotationAngle`).
-   S03: Rotation angle is passed explicitly to every ECI\<-\>ECEF
    function (`theta`), computed once per tick via
    `earthRotationAngle(tick, theta0)`. There is no global epoch state.
-   S03: Gravity is gravitation only (central + J2, ECI, valid for r \>=
    a). No J3/J4, tides or centrifugal term. Surface values match WGS84
    normal gravity to \~4e-5 m/s\^2 (equator) and \~1.2e-4 m/s\^2
    (pole). GM includes the atmosphere (WGS84).
-   S03: `ecefToGeodetic` throws within 0.001\*b (\~6.4 km) of the
    Earth's centre, where the normal is not unique. Longitude at the
    exact poles is returned as 0.
-   S03: `src/frames/ellipsoid.js` was added because geodetic conversion
    (frames) needs the WGS84 derived geometry and frames may not import
    world; `world/earth.js` re-exports it.
-   S03: `createSiteFrame` returns a frozen object, but its typed arrays
    (`ecef`, `enuFromEcef`) stay mutable by convention (same class of
    issue as the deferred S02 interp item).
-   S03: The original IMPLEMENTATION_STEPS S03/S04 context blocks did
    not list `src/frames/ellipsoid.js`, `src/world/earth.js` or
    `src/config/units.js`; verify these remain represented in the
    current planning context when relevant.
-   S03: PROJECT-F9_3D_PLAN.md was not in the original S03 bundle, so
    Plan §4/§6 may need a later documentation reconciliation.
-   S04: `src/config/constants.js` gained `US76`, `WIND`, `EPHEMERIS`
    blocks (the single source for the atmosphere layer table, wind
    defaults and Sun/Moon series coefficients). Values were typed from
    the named standards (US76 layer table, Astronomical Almanac
    low-precision formulas), not re-checked against the source
    documents; tests check them against published results (US76 table
    values, equinox/solstice/eclipse/phase dates).
-   S04: above 86 km the atmosphere is an isothermal extrapolation, NOT
    US76: \~3 % high at 100 km, \~25 % low at 120 km, \~20x low at 150
    km. Fine for ascent drag; unusable for orbit decay (a later step
    would need the US76 86-1000 km table). Below -5 km values are
    clamped. The temperature offset leaves pressure standard.
-   S04: wind is horizontal only (up = 0). The default profile is
    illustrative, not a sounding. Gusts/shear are pure functions of
    (altitude, time, seed), so they are replay-safe, but they vary with
    altitude and time only, not with lateral position.
-   S04: ephemeris treats UT as TT and ignores precession over a run
    (fine for hours/days). Sun \~0.05 deg, Moon \~0.3 deg / \~1 %
    distance. No Earth-shadow/eclipse test yet (Sun/Moon angular radii
    are provided for it).
-   S04: `theta0` for a dated scenario is
    `createEphemeris({ jd0 }).theta0` and must be passed to
    `earthRotationAngle(tick, theta0)`; nothing enforces that the sim
    uses the same value.
-   S04: sites data is approximate (about 0.01 deg) and heights are
    ellipsoid heights with sea surface = ellipsoid (flat geoid). Vehicle
    ids in `compatibleVehicles` (`f9b5`, `fh`, `starship`) are assumed;
    S10 must use the same ids or edit `data/sites.json`. `parts` are
    plain names; S21 gives them geometry.
-   S04: sites registry is split: `sites.js` is pure (takes parsed
    JSON), `sites-node.js` reads `data/sites.json` with `node:fs`. The
    browser build must fetch the file and call `createSitesRegistry`.
-   S04: `surfaceDistance` maps the ECEF chord onto a mean-radius sphere
    (\~0.3 % error); used only for ocean-area membership.
-   S04: S04 `npm run check` was not run in the original implementation
    session because the tools were not in the bundle; it was later run
    and passed in subsequent full-repository verification checkpoints.
-   S04: the ocean wave field named in Plan §6 is not part of S04's
    deliverable and is not implemented.
-   S04 hardening: the earlier steady-wind finite-speed issue was fixed
    in `src/world/wind.js`; profile-mode speed validation was separately
    noted as needing finite-value review. Do not assume it is resolved
    without checking the current implementation.

## Proposals (not yet decided)

-   Add a check that rejects `Math.random`, `Date.now`, `window`,
    `document` in core (Plan §2.5-6, PROTOCOL §2.5); S01 only checks
    imports.
-   Plan §6 (frames) text to add: the ECI/ECEF/geodetic/ENU/velocity
    conventions in the header comment of `src/frames/frames.js` are the
    written definition; Plan should link to it rather than duplicate it.
    Plan §4.1 file list: add `frames/ellipsoid.js`, `frames/frames.js`,
    `world/earth.js`, `world/gravity.js`.
-   Plan §6/§8 text: the real API is `createSiteFrame` (not
    `siteFrame`); sites load via `createSitesRegistry(json)` plus a Node
    loader; atmosphere/wind/ephemeris live in `src/world/`. Plan §4.1
    file list: add
    `world/{atmosphere-us76,wind,ephemeris,sites,sites-node}.js` and
    `data/sites.json`. PnI/ plan files were not in the original S03/S04
    bundles, so confirm and reconcile these descriptions when the plan
    is next edited.
-   For S10, review the stack-builder and vehicle-data bundler context
    before implementation. Keep context targeted; do not reintroduce
    broad globs or exceed the configured bundle budget.

## Change log

### 2026-12-12 · M1-FIX-1 · Real-browser stabilization & 3D visual fixes (`[L18]`)

Did: mirrored `web/` into `mirror_code/` (`web__*.txt`) by adding it to the bridge sync include
list. Fixed the `web/sim-full.html` `ReferenceError: scenario is not defined` by hoisting the
scenario binding across both boot paths (normal + `?launch=1` handoff) and made both rAF loops pause
and surface a visible red overlay on any unexpected error. Removed the three `runner-node.js`
(`node:fs`) imports from `web/fleet.html` — the black-screen root cause — since the page already
fetches its JSON. Made `.minimal-root` transparent/`z-index:1` over the `z-index:0` canvas (the
opaque root was hiding `sim-minimal.html`'s WebGL output) and added the same boot-error overlay to
all three pages. `session.applyCommand` now catches `SeparationError` from `stage.separate` /
`fairing.split` while pad clamps are active and records a warning `anomaly` instead of killing
`stepSimulation()`; the direct `separateStage`/`splitFairing` API still throws for S13 tests. Fixed
all six real-WebGL visual bugs: engine bells use an ascending `y` lathe (outward normals) and
`DoubleSide` engine/niobium materials; landing legs fold upward (`+Z`) against Stage 1 and swing
outward/downward on deploy via an inboard azimuth frame; grid fins are hollow 4-bar perimeter frames
with open waffle cells and serrated teeth; the 900 m pad disc and ocean patch sit below `y = 0`; the
sun light is a 220 m near light with a ±70 m shadow frustum, a brighter hemisphere fill and an
altitude/sun-driven deep-space→Florida-blue background blend; and the hull texture carries a clean
vertical `F A L C O N   9` wordmark + USA-flag emblem instead of a random dark rectangle/red stripe.
Added `tests/render/s22-browser-audit.test.mjs` (browser graph node-free/missing/syntax guard,
pad-clamp separation warning, 3D invariants).
Files: `web/{sim-full,sim-minimal,fleet}.html`, `src/ui/minimal.css`, `src/sim/session.js`,
`src/ui/controller.js`, `src/render/{vehicle-mesh,earth-sky,scene,textures}.js`,
`scripts/gemini_bridge_sync.mjs`, `tests/render/{s22,s22-browser-audit}.test.mjs`,
`tests/render/three-stub.mjs`, `ARCHITECTURE_MAP.md`, `PnI/STATE.md`.
Tests: `node tests/run.mjs s22` 8/8; chained s16 6/6 + s17 5/5 + s20 9/9 + s21 5/5; `npm run check`
constants 103 files / 0 problems, boundaries 97 files / 0 problems. Full `npm test` not run per the
mobile speed rule. Not committed until Gemini audits all four mirrored `web/*.html` files and
`src/render/*`, and the user verifies visually in a real browser.
Next: Gemini review of `[L18]` then real-browser user verification.

### 2026-12-11 · S22 · 1:1 photorealistic Falcon 9, high-fidelity Earth & Milestone M1 exit

Did: added `src/render/textures.js` — procedural (canvas, seeded, offline) PBR and Earth texture generator with graceful `null` fallback in headless Node: hull albedo/roughness/bump (cryogenic white, weld seams, cable raceway, reentry soot gradient, stencil banding), carbon-fibre weave, realistic stylised Earth (continent polygons, bathymetry, deserts/forests/ice, glossy-ocean roughness, night city lights) and a cloud deck. Overhauled `vehicle-mesh.js` with detail tiers: twin raceways, Octaweb heatshield bulkhead + gussets + hold-down lugs, interstage separation pusher/actuator/RCS pods, telescopic A-frame carbon legs (fairing shell, piston, articulated footpad, dual upper struts on medium+), perforated waffle grid fins (2×2 low, 3×3 medium, 4×4 + serrated teeth high/ultra), parabolic Rao `LatheGeometry` engine bells with turbopump ducts, cooling rings and data-driven MVac niobium ribs, plus fairing seam flanges/ribs. `plume.js` gains four Mach-diamond shock nodes (fading as the plume expands), a nozzle exit glow and a 4.2× vacuum plume with an orange→violet colour transition. `earth-sky.js` now uses the realistic Earth maps, adds a rotating 3D cloud deck and a view-dependent Rayleigh/Mie atmosphere shader with a sunset-terminator band. `quality.js` adds `detailLevel`/`textureSize`/`earthTexWidth`/`clouds`/`machDiamonds`; `scene.js` passes them to the mesh/plume managers and applies `setDetailLevel` on quality changes. Applied the 2 S21 polish items: the launch mount pedestal top is flush at `y = 0` with four hold-down clamp arms, and the minimal shell's Launch calls `controller.play()` while STAGE SEP matches `separation` and `stage-separate`.
Files: `src/render/{textures,vehicle-mesh,plume,earth-sky,scenery,quality,scene}.js`, `src/ui/minimal-shell.js`, `tests/render/s22.test.mjs`, `ARCHITECTURE_MAP.md`, `PnI/STATE.md`.
Tests: `node tests/run.mjs s22` 5/5; final chained s16 6/6 + s17 5/5 + s21 5/5 + s22 5/5; `npm run check` constants 103 files / 0 problems, boundaries 97 files / 0 problems; `npm run bridge:sync` 188 mirrored files. Full `npm test` not run per the mobile speed rule. Not committed until Gemini clears `[L16]`. **Milestone M1 (Simulator) is complete and ready for exit audit.**
Next: Gemini M1 exit audit of `[L16]`.

### 2026-12-11 · S21 · Base scenery & SpaceX-minimal pro launching page

Did: added `src/render/scenery.js` — data-driven base scenery for every site in `data/sites.json` (no hardcoded ids): launch pads (38 m apron, pedestal + flame trench, 66 m strongback, 4×78 m lightning masts, LOX/RP-1 tank farm and a toggleable static showoff Falcon), landing zones (45 m pad, painted 34 m target ring, central X, four floodlights) and droneships (91×52×4.5 m barge, four hazard deck strips, deck target ring + X, four corner containers, aft blast shield) — placed through the floating origin, oriented from the site ENU basis + heading (local X = East′, Y = Up′, Z = -North′), culled above 150 km and disposed cleanly. Wired it into `src/render/scene.js` (`scenery`, `setSceneryOptions`/`getSceneryOptions`, `scenerySites` in `getStats`, quality propagation, dispose). Added `src/ui/minimal-shell.js`, `src/ui/minimal.css` and `web/sim-minimal.html`: the full-bleed SpaceX-broadcast page with a brand strip, a compact control pill (play/pause, one-click Launch → ignite + clamp release, stage separation, legs, seven cameras, Local/Planet, quality, scenery/showoff toggles, HUD collapse + floating restore, Control Room/Fleet links) and the bottom telemetry bar (SPEED km/h + m/s, ALTITUDE km + m, T+/T- clock, phase pill, six milestone pills lit from the event log). `sim-minimal.html` supports the `?launch=1` fleet handoff. Added `Minimal` links to `dom-shell.js` and `fleet-shell.js`. Applied the three S20 carryovers: handlers re-render via `renderSlide(...)` so panels never duplicate, `<select>` catalog ids are preserved as strings, and Save Part clones schema specs while only updating `default`.
Files: `src/render/{scenery,scene}.js`, `src/ui/{minimal-shell,minimal.css,dom-shell}.js`, `src/ui/fleet/fleet-shell.js`, `web/sim-minimal.html`, `tests/render/s21.test.mjs`, `ARCHITECTURE_MAP.md`, `PnI/STATE.md`.
Tests: `node tests/run.mjs s21` 5/5; final chained s16 6/6 + s17 5/5 + s20 9/9 + s21 5/5; `npm run check` constants 102 files / 0 problems, boundaries 96 files / 0 problems; `npm run bridge:sync` 186 mirrored files. Full `npm test` not run per the mobile speed rule. Not committed until Gemini clears `[L15]`.
Next: Gemini review of `[L15]`, then S22 validation & M1 exit.

### 2026-12-10 · S20 · Fleet pages: parts editor, stack builder, payloads, missions & "Fly This"

Did: added the `src/ui/fleet/` layer — `part-editor.js` (schema-driven field descriptors from a part's `params` schema, unit-aware validation, live mass/COM preview, and the shared `FleetError` type), `stack-editor.js` (recursive stack/attachment tree, immutable `mutateStack` actions, payload injection and live `evaluateVehicleStack` reporting mass, height, TWR(SL) and Δv), `mission-store.js` (a fleet catalogue of custom parts, vehicles, payloads and missions over the shipped `data/` catalogue, JSON export/import, the versioned `f9soa.launch.v1` launch handoff plus `loadLaunchHandoff`/`createControllerFromHandoff`) and `fleet-shell.js` (the four-slide DOM shell: Parts Editor, Stack Builder, Payloads, Missions, with a nav bar, flash messages and the "Fly This" button). Added `fleet.css`, the `web/fleet.html` workspace page, the `sim-full.html?launch=1` entry point and a `Fleet` link in the mission-control top bar. The fleet store now exposes the shipped catalogue (`listStructures`, `listVehicles`, `getTemplates`), so the Stack Builder is data-driven instead of hard-coding vehicle ids; `FleetError` is defined once in `part-editor.js` and re-exported by `stack-editor.js`.
Files: `src/ui/fleet/{part-editor,stack-editor,mission-store,fleet-shell,fleet.css}`, `tests/ui/s20.test.mjs`, `web/{fleet,sim-full}.html`, `src/ui/dom-shell.js`, `ARCHITECTURE_MAP.md`, `PnI/STATE.md`.
Tests: `node tests/run.mjs s19` 6/6; `node tests/run.mjs s20` 9/9; `npm run check` constants 100 files / 0 problems, boundaries 94 files / 0 problems; `npm run bridge:sync` 182 mirrored files. Full `npm test` not run per the mobile speed rule.
Next: Gemini review of `[L14]`, then S21 base scenery & sim-minimal.

### 2026-12-10 · S19 · Telemetry, graphs, multi-body cards, timeline & glossary

Did: added `src/ui/telemetry-store.js` (idempotent 12-channel registration on `session.recorder` with active-body resolution, finite guards for pad/hyperbolic states, frozen per-body cards, separation body watcher and category/search timeline filtering), `src/ui/graph-math.js` (windowed series extraction, deterministic downsampling that keeps first/last, flat-line-safe bounds and viewport mapping) and `src/ui/glossary-data.js` (16 aerospace terms + case-insensitive search). Added five panels (`telemetry`, `graphs`, `bodies`, `timeline`, `glossary`) and wired them into `panels/index.js`, all five workspace presets, `dom-shell.js` (body-watcher auto-open) and `theme.css`. The controller now exposes `getTelemetryChannels`/`getTelemetryLatest`/`getBodiesSummary`/`getEvents`/`exportRecorderCSV`/`exportRecorderJSON`/`clearRecorder`/`followBody`; `loadScenario` re-registers channels on the fresh recorder. Recorder CSV/JSON remain the single export source. G22 follow-up: restored every missing DOM `.append()` in `dom-shell.js` and the panels (topbar brand/stats/actions, panel head/tools/body, sheet title, telemetry rows, body metrics, graph pills/swatches, fueling totals, time-scale buttons, view strip, RCS section, timeline filter) and added a headless DOM-stub mount regression.
Files: `src/ui/{telemetry-store,graph-math,glossary-data,controller,layouts,dom-shell,theme.css}`, `src/ui/panels/{index,telemetry,graphs,bodies,timeline,glossary}.js`, `tests/ui/{s18,s19}.test.mjs`, `ARCHITECTURE_MAP.md`, `PnI/STATE.md`.
Tests: `node tests/run.mjs s19` 6/6; `node tests/run.mjs s18` 11/11; `npm run check` constants 96 files / 0 problems, boundaries 90 files / 0 problems. Full `npm test` not run per the mobile speed rule. G22 DOM-append fixes + the headless `mountControlRoom` regression are included.
Next: Gemini review of `[L13]` (G22), then S20 fleet pages / scenery.

### 2026-12-10 · S18 · Full mission-control UI framework & command deck

Did: added `src/ui/panel-registry.js` (typed `UiError`, frozen dock zones, validated panel specs), `src/ui/layouts.js` (dock/float/collapse/visibility/reorder, five workspace presets `ascent|staging|landing|orbit|debug`, phone mode with `setViewportWidth`/`setLayoutMode`/`setActiveSheet`, versioned JSON export/import), and `src/ui/controller.js` (mission-control brain: command-deck actions, fueling, environment, time/fast-forward, quicksave/quickload, camera/view/quality delegation and auditable cheats). Added the six panels under `src/ui/panels/` plus `index.js`, the dark `src/ui/theme.css`, the responsive `src/ui/dom-shell.js` (desktop docks + floating windows, phone tab-bar + bottom sheet, throttled HUD refresh) and `web/sim-full.html`. Every manual flight action is a `session.bus` command with `source: 'manual'`; state-mutating cheats only run through `src/sim/cheat.js`. Applied the two S17 carryovers: droneships are included in `groundSiteCandidates()` and `planetView` calls `velocityArrow.setLength?.()`.
Files: `src/ui/{panel-registry,layouts,controller,dom-shell,theme.css}`, `src/ui/panels/{index,command-deck,fueling,environment,time-controls,camera-view,cheat-scenario,dom}.js`, `tests/ui/s18.test.mjs`, `web/sim-full.html`, `src/render/{cameras,planet-view}.js`, `src/sim/scenarios.js` (scenario exposes its parsed `data` so the controller can rebuild scenarios), `tests/render/three-stub.mjs` (`ArrowHelper.setLength`), `ARCHITECTURE_MAP.md`, `PnI/STATE.md`.
Tests: `node tests/run.mjs s18` 11/11; `npm run check` constants 88 files / 0 problems, boundaries 82 files / 0 problems. Final chained s17 + s18 verification is recorded in the bridge ticket. Full `npm test` not run per the mobile speed rule.
Next: Gemini review of `[L11]`, then S19 telemetry, graphs, multi-body cards and event timeline.

### 2026-12-10 · S17 · Nine-camera rig, local/planet view & osculating orbits

Did: added `src/render/orbit-math.js` (pure Float64 two-body Kepler elements, ellipse/hyperbola/parabola sampling, degenerate radial guard, apoapsis/periapsis and atmosphere/ground sphere intersections), `src/render/cameras.js` (all nine camera modes plus the local 8 m–50 km / planet 500 m–80,000 km zoom envelopes and pointer/wheel controls), and `src/render/planet-view.js` (local vs planet visibility, per-body orbit lines, focus markers, bounded ECI trails, fast-forward `recordSample` hook and distance-scaled velocity arrow). `src/render/scene.js` now wraps the rig/planet view while keeping the S16 engine API intact; `web/s16-preview.html` gains camera mode, view toggle and Ap/Pe HUD controls. Recorded the locked S22 1:1 photorealistic Falcon 9 + Earth overhaul deliverable without implementing it.
Files: `src/render/{orbit-math,cameras,planet-view,scene}.js`, `tests/render/{s17.test.mjs,three-stub.mjs}`, `tests/render/s16.test.mjs` (shared stub import), `web/s16-preview.html`, `PnI/STATE.md`, `ARCHITECTURE_MAP.md`.
Tests: `node tests/run.mjs s17` 5/5 and `node tests/run.mjs s16` 6/6 during development; chained final verification s16 + s17 + `npm run check` (constants 76/0, boundaries 70/0). Full `npm test` not run per the mobile speed rule.
Next: Gemini review of `[L10]`, then S18 full-control UI framework.

### 2026-12-09 · S16 post-review · G19–G21 real-3D fixes

Did: Earth centre is now placed through the floating origin (`earthGroup.position = f(origin)`) instead of sitting at `[0,0,0]`, and the pad marker offsets along local geodetic Up. Plume cones rotate from +Y onto +Z, engine bells extend aft (`z = -length`), plume groups start at the nozzle exit and are re-parented whenever a staging rebuild replaces a body rig. Grid fins now project radially outboard with a radial hinge (`rotation.x`), gimbal pitch/yaw map to +X/+Y correctly, and `setQuality` propagates atmosphere/shadows/ocean/plumes to the Earth/sky and plume managers.
Files: `src/render/{earth-sky,plume,vehicle-mesh,scene}.js`, `tests/render/s16.test.mjs`.
Tests: `node tests/run.mjs s16` 6/6 (with 3 targeted G19–G21 assertions); `npm run check` constants 73 / boundaries 67, 0 problems. Full `npm test` not run per the mobile speed rule.
Next: re-review of `[L9]`, then S17 cameras.

### 2026-12-09 · S16 · Three.js render core (floating origin, meshes, plumes, Earth/sky, overlays)

Did: added `src/render/*` as an injected-Three.js view layer: `floating-origin.js` (Float64 ECI→Y-up bridge and `[w,x,y,z]`→`(x,y,z,w)` quaternion conversion), `quality.js` (4 presets + overrides), `vehicle-mesh.js` (data-driven part-tree meshes, leg/fin/gimbal articulation, per-body manager that rebuilds only when the node set changes), `plume.js` (pressure-aware two-layer plumes + RCS puffs), `earth-sky.js` (WGS84 sphere, GLSL atmosphere, seeded stars, ephemeris Sun/Moon, local ground patch), `debug-overlays.js` (6 toggles) and `scene.js` (renderer, camera, engine API). Added `web/s16-preview.html`.
Files: `src/render/{floating-origin,quality,vehicle-mesh,plume,earth-sky,debug-overlays,scene}.js`, `src/vehicle/stack-builder.js` (render geometry capability), `src/sim/scenarios.js` (aero binding carryover), `src/sim/cheat.js` (free root anchor carryover), `tests/render/s16.test.mjs`, `web/s16-preview.html`.
Contracts: no top-level `'three'` import anywhere in `src/render/*`; `THREE` is an argument to every factory. `capabilities.geometry = { type, length, ringFraction, params }` on structures and cylindrical bodies. Render never writes `sim.state`.
Tests: `node tests/run.mjs s16` 6/6; chained S15–S16 targeted regression green; `npm run check` constants 73 / boundaries 67, 0 problems. Full `npm test` not run per the mobile speed rule (last full run before S15: 740/740).
Next: S17 cameras. Needs: mirror sync + Gemini review of `[L8]`.

### 2026-12-09 · S15 · snapshots, cheats, fast-forward, scenarios

Did: added `src/sim/snapshot.js` (hash-verified quickload), `cheat.js` (auditable fuel/teleport/orbit/attitude), `fastforward.js` (sync + yielding, event/predicate stops) and `scenarios.js` (7 phases); added narrow `exportState`/`importState` seams to events, contact, hardware, bus, recorder, session and feed (feed restores full tank states so mass/inertia round-trip bit-exactly).
Files: `src/sim/{snapshot,cheat,fastforward,scenarios}.js`, `src/sim/{events,contact,hardware,bus,recorder,session}.js`, `src/vehicle/feed.js`, `tests/sim/s15.test.mjs`.
Contracts: new S15 APIs; `EVENT_TYPES` gains `cheat`; feed gains `exportState`/`importState`; snapshot `SNAPSHOT_VERSION = 1`.
Tests: `node tests/run.mjs s15` 5/5; chained S12–S15 targeted regression green; `npm run check` constants 66 / boundaries 60, 0 problems. Full `npm test` not run per the mobile speed rule (last full run before S15: 740/740).
Next: S16 render core. Needs: mirror sync + Gemini review of `[L7]`.

### 2026-12-04 · Housekeeping · stale files removed before S11

Did: removed stale backups and historical notes (old `_bundle` output,
S07/S08 working notes, generated measurement text and duplicate
archives) while keeping the planning documents, all source, tests and
tools. Files: deletions only; no production contract changed. Tests:
`npm test` 677/677 (46 files) and `npm run check` OK before the S11
work below. Commit: `4ec86aa`. Next: S11.

### 2026-12-04 · S11 · rigid-body core and force assembly

Did: completed S11 on top of the initial core commit `dac78bc`. Added the
missing `src/sim/aero-binding.js` adapter and the headless
`src/sim/runner-node.js`, plus `tests/sim/` coverage. Forces are
assembled once per tick at the start-of-tick state: central + J2
gravity, thrust per engine at its transformed position with lever-arm
torque, co-rotating wind, and the S09 vehicle aero model about the COM.
Translation is kick-drift-kick (velocity Verlet); rotation is RK4 on
`(q, ω)` with renormalisation. Pad hold pins a body to a site frame with
exactly zero ground-relative motion. Files:
`src/sim/{state,core,aero-binding,runner-node}.js`,
`tests/sim/{helpers.mjs,state.test.mjs,core.test.mjs,forces.test.mjs,runner-node.test.mjs}`,
`tools/measure-integrators.mjs` (measurement), Plan decision D-S11-1.
Contracts: body state is COM `r/v` in ECI, `q` body→ECI, `ω` in body
axes; the aero hook returns body-axis force and COM moment; `engineInput`
is the temporary throttle interface. Tests: `npm test` 698/698 (50
files); `npm run check` constants 53 files/0 problems, boundaries 47
files/0 problems. Done criteria are directly tested: vacuum energy and
angular-momentum drift below threshold, atmospheric drop terminal speed
within 2% of analytic, and identical determinism hashes across runs.
Next: S12 command bus, events, recorder and scripted ascent.

### 2026-12-04 · S10 · by Claude (Sonnet 5.5), reviewed by ChatGPT

Did: delivered data-driven F9B5, Falcon Heavy and legacy vehicle stacks, generic assembly builder with radial attachments, and mass/COM/inertia/TWR/ideal-vacuum Δv reporting. Corrected tank stack extent to the tank's exact external envelope.
Files: `data/vehicles/f9-vehicles.json`, `src/vehicle/stack-builder.js`, `src/vehicle/vehicle-report.js`, `tests/vehicle/vehicle-data.mjs`, `tests/vehicle/stack-builder.test.mjs`, `tests/vehicle-report.mjs`.
Contracts: vehicle data schema and stage, propellant-tank, engine, RCS and aero capabilities documented in the builder header and vehicle data.
Tests: NOT RUN in the real Termux repository. Claude reported syntax checks only. Pending: `npm test`, `npm run check`, `node tests/vehicle-report.mjs`.
Next: finish S10 local verification and any corrections; then S11. Notes and modelling assumptions are recorded under S10 Open issues.

### 2026-12-04 · S09 · review corrections and official closure

Did: completed the S09 evidence-validity corrections for planar
spanwise flow and declared Reynolds ranges, aggregate evidence flags,
and explicit static pitch-stability tests. Preserved the unsupported
Mach 0.3–5 evidence gap without interpolation. Tests: user-reported
Termux run, 661/661 passed, 0 failures, 45 test files. Repository
checks: constants 46 files/0 problems; boundaries 41 files/0 problems.
`git diff --check` passed. Code commit
`35b069121f47101c80aae731c880454557cb0ae8` pushed to
`origin/feature/s06b-structures`. S09 is closed. Next: S10 Vehicle
data & stack builder.


### 2026-12-03 · S08b · final test correction and closure

Did: corrected the two remaining feed test assumptions:
immutable-snapshot verification now compares against a captured original
value (avoids exact-decimal floating-point assumptions), and determinism
throttle samples are derived from the engine's actual `throttleMin`
through 1.0. Files: `tests/vehicle/feed.test.mjs` only in this final
correction. Contracts: no production contract changed. Tests:
user-reported real Termux run `npm test` 603/603, 0 failures, 42 files;
`npm run check` constants 42 files/0 problems and boundaries 37 files/0
problems; `git diff --check` no reported error. Commit:
`1d8065350c814144829a0b1670a893732a058c7a`, pushed to
`origin/feature/s06b-structures`. Next: S09 aero surfaces and heating;
preview the S09 bundle and verify context/budget before implementation.

### 2026-12-03 · S08b · feed-system integration corrections

Did: made feed mass-cache invalidation transactional; added unbound
mass-source validation; added machine-readable `propellantId` to liquid
engine records; fixed caller O/F override for already-resolved engine
objects. Files: `src/vehicle/feed.js`, `src/parts/engine-data.js`,
`tests/vehicle/feed.test.mjs`, `tools/patch-engine-propellant-id.mjs`.
Contracts: tank states are published only after all changed-tank mass
invalidations succeed; `massSource()` must be paired with
`bindMassTarget()`; engine/tank compatibility uses explicit propellant
IDs. Tests: this commit initially left two test-only failures (601/603);
both were corrected in the subsequent test-only commit above. Final full
suite is 603/603. Commit: `5ca82d867bebb738bab2c976b887041f1467c9ad`,
pushed to `origin/feature/s06b-structures`. Next: final test
corrections, then full S08 verification.

### 2026-12-03 · S08b · initial feed-system implementation

Did: implemented per-tank propellant feed routing, engine
demand/allocation, deterministic priority and starvation handling,
crossfeed controls, per-tank/master fueling, immutable snapshots and
assembly mass-cache integration. Files: `src/vehicle/feed.js`,
`tests/vehicle/feed.test.mjs`; uses `src/vehicle/assembly.js` and
`src/vehicle/massprops.js`. Contracts: liquid bipropellant feed only;
normalized loading fractions `[0,1]`; engine O/F must be established or
explicitly opted into; no global propellant pool. Tests: initial
implementation and subsequent integration corrections were verified in
the real repository; final complete result is recorded in the latest
S08b entry above. Next: S08b integration audit and final acceptance.

### 2026-12-03 · S08a · assembly and mass-properties completion

Did: completed the assembly tree, stable part-instance identity, named
attach-point validation, attachment/subtree detachment and full 3D
assembly mass properties with cache invalidation. Files:
`src/vehicle/assembly.js`, `src/vehicle/massprops.js`,
`tests/vehicle/assembly.test.mjs`, `tests/vehicle/massprops.test.mjs`,
`tests/vehicle/massprops-parts.test.mjs`, `tests/vehicle/helpers.mjs`.
Contracts: full rotated inertia tensors and parallel-axis terms are
included; asymmetric part centroids are supported; detached subtrees no
longer contribute to the source assembly. Simulation Body creation and
inherited velocity/momentum remain out of scope. Tests: S08a tests are
included in the final user-reported full-repository result of 603/603;
no separate final S08a-only count is recorded here. Next: S08b feed
system, built on the accepted assembly/mass-properties APIs.

### 2026-12-03 --- S08 planning split

-   Did: Split the former broad S08 scope into S08a assembly/mass
    properties and S08b propellant feed.
-   Files: Updated `IMPLEMENTATION_STEPS.md` and this STATE; misplaced
    S07 notes are archived under `PnI/archive/S07/`.
-   Contracts: S08a owns the assembly tree and full 3D mass properties;
    S08b depends on S08a and owns per-tank feed routing.
-   Tests: Planning-only change; no project source code or test results
    changed.
-   Next: S08a and S08b implementation completed; S08 is now closed.
-   Notes: Detached simulation-body creation and inherited
    velocity/momentum remain outside S08a.

### 2026-12-03 · S07 · final code closure

Did: completed engine/actuator contracts, F9/MVac/Starship engine
layouts, RCS reference model and validation; current Raptor V3 records
are separated from 2024 developmental history. Files:
`src/parts/{engine-data,engines,actuators,engine-layout-data,engine-layouts,rcs-data,rcs}.js`;
associated engine, actuator, layout and RCS tests;
`src/config/constants.js` angle default. Contracts: RCS exposes layout
validation and deterministic duty/PWM/per-thruster-force command
evaluation; limitations are recorded under Open issues. No Plan locked
decision changed. Tests: user-reported real repository `npm test`
533/533; constants check 38 files / 0 problems; boundaries check 34
files / 0 problems. Commit: `3f65501cf50295f5f6faa655bde19e35a68309b3`,
pushed to `origin/feature/s06b-structures`; local and remote SHA
matched. Next: S08a --- assembly tree and mass properties. S08a/S08b
planning split and bundle context are now completed.

### 2026-12-02 · S06b · structural mass completion

Did: completed S06b structural mass foundations and F9B5
mass-report/provenance integration on the accepted S06 branch history.
Files: S06 work includes `src/math/geometry.js`,
`src/parts/structures.js`, `src/parts/mass-layers.js`,
`src/parts/tanks.js` and associated tests. Contracts: see
`S06a_AUDIT.md` for S06a tank/geometry contract changes; structural mass
reports retain physical, subsystem and calibration layers. Tests: no
isolated S06b-only count is preserved here; S06 is included in the
subsequently user-verified full-repository S07 closure suite. Commits in
history: `15c43e9` (S06b structural foundations), `beaaaa8` (F9B5 mass
reporting and provenance). Next: S07 engine and actuator implementation.

### 2026-12-02 · S06a baseline · Codebuff

Did: added shared geometry and tank model; corrective pass addressed
dome membrane sizing, flat-bulkhead status, baffle displacement and
quadrature cache safety. Files: `src/math/geometry.js`,
`src/parts/tanks.js`, `tests/math/geometry.test.mjs`,
`tests/parts/tanks.test.mjs`. Contracts: added geometry mass-property
helpers; revised tank wall status, capacity and state outputs;
fillFraction uses fluid-available volume. Tests: Codebuff-reported
408/408 and npm run check pass on Node 26.13.1; Termux/Node 22 not
verified. Next: independent Claude S06a engineering audit and refinement
from cde06d9. S06b not started. Notes: implementation is on
experiment/s06a-tanks; main remains unchanged.

### 2026-12-02 · S05-D + final integration review

Did: completed propellant catalog and review corrections; validated
pressurant and notEstablished records, quantity provenance,
engine-specific O/F, component-derived bulk density and chilled LOX
limitations. Files: `src/parts/propellants.js`,
`tests/parts/propellants.test.mjs`,
`tests/parts/propellants-registry.test.mjs`. Contracts: propellant
records include
`mixtureRatio.{basis,referenceEngine,scope,chamber,gasGenerator}` and
`quantity.rangeMeaning`. Existing S05-A/B/C contracts remain intact.
Tests: user-reported real-repo `npm test` 360/360; check-constants 26
files / 0 problems; check-boundaries 22 files / 0 problems;
`git diff --check` clean. Commit:
`31d9b666e2733715a6eb95244713481ca9a5fb02` (pushed to main). Next: S06a
--- tanks. Notes: Merlin source names the reference engine Merlin 5;
code currently says Merlin 1D. Preserve this naming distinction for S07
source reconciliation. Chilled densities remain estimates; N2 gas
density is ideal-gas only; hydrazine is a placeholder.

### 2026-12-02 · S05-C correction · material data provenance

Did: corrected material source provenance, condition metadata, and
reference values; added consistent `nominalFibreVolume` record shape.
Files: `src/parts/materials.js`, `tests/parts/materials.test.mjs`.
Contracts: material record shape includes `nominalFibreVolume`;
density/strength/emissivity provenance metadata refined. Tests:
user-reported local run: npm test 320/320; check-constants 25 files / 0
problems; check-boundaries 25 files / 0 problems; git diff --check
clean. Commit: `fb90052c76841e34bd426bd0c504004a19defba4` (pushed to
main). Next: S05-D propellants. Final S05 integration review remains
after S05-D.

### 2026-12-01 · S05-C · materials catalog

Did: added the six-material reference catalog with source/evidence and
property-condition metadata. Files: `src/parts/materials.js`,
`tests/parts/materials.test.mjs`. Contracts: added MATERIALS,
getMaterial, hasMaterial, listMaterials, resolveMaterialRef APIs. Tests:
user-reported local run: npm test 320/320; check-constants 25 files / 0
problems; check-boundaries 21 files / 0 problems (initial implementation
verification before the subsequent provenance correction was also
reported as 320/320). Commit:
`aef2989ce1daebd4fbb4aa6dcb50519e0b5c8bce`. Next: S05-D propellants;
material catalog accepted after the subsequent correction commit above.

### 2026-12-01 · S05-B · part definition registry

Did: added the generic part definition registry using the existing
parameter schema and optional catalog resolver. Files:
`src/parts/registry.js`, `tests/parts/registry.test.mjs`. Contracts:
createPartRegistry with register/get/validate/has/list; metadata is
snapshotted and frozen. Tests: user-reported local run: npm test
293/293; check-constants 24 files / 0 problems; check-boundaries 20
files / 0 problems. Commit: `bacdeab6ce46b7e0538f2b859b6945d312f27fc3`.
Next: S05-C materials catalog.

### 2026-12-01 · S05-A · parameter schema

Did: added SI parameter schemas, unit conversion, defaults, reference
validation and readable validation errors. Files: `src/parts/schema.js`,
`tests/parts/schema.test.mjs`. Contracts: defineSchema / validateParams
/ resolveParams and unit-table APIs; caller unit descriptors are
snapshotted. Tests: user-reported local run after corrections: npm test
275/275; check-constants 23 files / 0 problems; check-boundaries 19
files / 0 problems. Commit: `5cf4fd940955c2946744126d9948a14551a86938`.
Next: S05-B part definition registry.

### 2026-12-01 · S04 hardening · steady wind finite-speed validation

Did: `createWind` steady mode now rejects non-finite speeds (Infinity,
-Infinity, NaN) with RangeError. Files: `src/world/wind.js`,
`tests/world/wind.test.mjs`. Contracts: `steady.speed` error message now
explicitly requires a finite number \>= 0. Tests: real repo npm test
253/253; npm run check clean (22 constants files, 18 boundary files);
git diff --check clean. Claude scratch verification: 59/59. Commit:
`26f0e50c3a4e3dbfe77a11d7f419665380d60699`. Notes/risks: Profile-mode
speed validation remains open; see S04 Open issues.

### 2026-12-01 · S04 · by Claude (claude-sonnet-5-5)

Did: US76 atmosphere (T, p, rho, a, mu; documented extrapolation), wind
(none/steady/profile/stochastic, seeded pure-function gusts + shear),
Sun/Moon ephemeris + sidereal theta0, sites registry + data/sites.json
(3 pads, 3 LZs, droneship, ocean area). 47 new tests. Files:
`src/config/constants.js` (+US76, WIND, EPHEMERIS),
`src/world/{atmosphere-us76,wind,ephemeris,sites,sites-node}.js`,
`data/sites.json`,
`tests/world/{atmosphere-us76,wind,ephemeris,sites}.test.mjs`.
Contracts: new APIs only; constants.js exports added, none removed.
`atmosphere(out{T,p,rho,a,mu}, z, deltaT)`; `windAt` returns ENU
\[E,N,0\] relative to the ground and `airVelocityEci` adds w x r;
ephemeris gives unit ECI vectors + distance \[m\]. Tests: scratch repo
(supplied files + a stub tests/helpers.mjs, no tools/check-\*): 58/58
(11 constants + 47 new); the 47 new also pass with SIM_HZ=100. Full
suite and `npm run check` were NOT run on the real repo in that original
implementation session. Next: S05 Parts registry, materials,
propellants. Notes/risks: see S04 Open issues (extrapolation limits,
assumed vehicle ids, constants typed from standards).

### 2026-12-01 · S03 · by Claude (claude-sonnet-5-5)

Did: frames (ECI\<-\>ECEF position/velocity with w x r,
geodetic\<-\>ECEF WGS84 \<1 mm, ENU, site frames), Earth model,
central+J2 gravity with potential. 41 new tests. Files:
`src/frames/{ellipsoid,frames}.js`, `src/world/{earth,gravity}.js`,
`tests/frames/frames.test.mjs`, `tests/world/{earth,gravity}.test.mjs`.
Contracts: new APIs only (see header of `src/frames/frames.js` for
conventions); `theta` passed explicitly; geodetic triple is \[lat, lon,
alt\] in rad/rad/m; ENU matrix rows are E, N, U. Tests: in a partial
scratch repo (only files supplied, no tests/tools or
tests/math/{quat,...}) npm test 81/81 (40 existing + 41 new), npm run
check OK; with SIM_HZ=100 all S03 tests and both scans pass (only the
three existing 80 Hz assertions in constants.test fail, as designed).
Full 164+41 suite NOT run by Claude: not rerun on the real repo. Next:
S04 Atmosphere, wind, ephemeris, sites. Notes/risks: sites registry
should call createSiteFrame with radians (toSI(x, DEG)); ephemeris must
share the ECI definition above.

### 2026-12-01 · S02 · by Claude (claude-sonnet-5-5)

Did: implemented the math library: vec3, quat, mat3, integrators, 1D/2D
interpolation, seeded PRNG with Gaussian generation, and statistics.
Added 85 tests. Files:
`src/math/{vec3,quat,mat3,integrators,interp,prng,stats}.js`,
`tests/math/{approx.mjs,vec3.test.mjs,quat.test.mjs,mat3.test.mjs,integrators.test.mjs,interp.test.mjs,prng.test.mjs,stats.test.mjs,determinism.test.mjs}`.
Contracts: allocation-free out-first API; matrices are row-major
Float64Array(9); quaternions use \[w,x,y,z\] Hamilton convention, q =
body→ECI; statistics expose quantile(xs, fraction), with fraction in
\[0,1\]. Tests: Claude reports npm test 140/140 and npm run check clean.
With SIM_HZ=100, math tests 85/85 and scans clean. Node 22. Quaternion
norm drift after 1e6 renormalised steps \<1e-12; determinism hashes
match across repeated runs, including a restored mid-run snapshot;
Mulberry32 cross-checked against the canonical algorithm for 1e5 draws
across three seeds. These tests were not independently rerun on Termux.
Next: S03 Frames & Earth model. Include the S03 implementation-step
specification and src/math/{vec3,quat,mat3}.js as API context in the
next bundle.

### 2026-12-01 · S01 guidance frequency correction

Did: aligned GUIDANCE_HZ with locked Plan D04 at 80 Hz. Files:
`src/config/constants.js`, `tests/config/constants.test.mjs`. Contracts:
GUIDANCE_EVERY_N_TICKS is the average interval; isGuidanceTick uses
deterministic integer phase scheduling. Tests: npm test 55/55 passed;
npm run check passed. Next: S02 math library.

### 2026-12-01 · S01 · by Claude (claude-sonnet-5-5)

Did: repo skeleton, constants + tick helpers, units, static server,
constants + boundary checks, test runner. Files: `package.json`,
`src/config/{constants,units}.js`,
`tools/{serve,check-constants,check-boundaries}.mjs`,
`tools/lib/{files,js-lex}.mjs`, `tests/{run,harness,helpers}.mjs`,
`tests/{config,tools,runner}/*.test.mjs`. Contracts: new
constants/units/harness APIs; no plan text changed (see Open issues).
Tests: npm test OK (54/54), npm run check OK; SIM_HZ=100 OK; planted
9.80665 fails both. Node 22. Next: S02 math library.

### Planning session · by Claude

Did: wrote PLAN, IMPLEMENTATION_STEPS, PROTOCOL, STATE, tools/bundle.mjs
from an audit of the 2D repo. Files:
`PnI/{PROJECT-F9_3D_PLAN.md, IMPLEMENTATION_STEPS.md, PROTOCOL.md, STATE.md, tools/bundle.mjs}`.
Contracts: none (initial). Tests: bundle.mjs smoke-tested in a sandbox
with the PnI / repo / \_bundle layout; repo code did not exist yet.
Next: S01. From the parent folder run `node PnI/tools/bundle.mjs S01`
and upload `_bundle/S01-V1__*`.
