# STATE --- PROJECT-F9_3D

**Current milestone:** M1 (Simulator)
**Current step:** S22 — Validation & M1 exit (S21 complete; S22 deliverables done, user sign-off pending)
**Repository:** `Project-F9-SOA` (sibling of `PnI/`)
**Branch:** `SOAbuff`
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
  S15    Snapshots, cheat, fast-forward                   done
  S16    Render core                                      done
  S17    Cameras, local & planet view                     done
  S18    Full-control UI framework                        done
  S19    Telemetry, graphs, body cards                    done
  S20    Fleet pages                                      done
  S21    Base scenery & sim-minimal                       done
  S22    Validation & M1 exit                             in-progress

Status values: `todo` · `in-progress` · `done` · `blocked`.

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

-   **S12:** Command bus, event log, telemetry recorder, propellant feed wiring and a
    scripted ascent are delivered. `sim/bus.js` (typed, tick-stamped, source-tagged commands
    with strict payload validation, deterministic dispatch order, ordered replay log and
    late-command refusal), `sim/events.js` (frozen, seq/tick-stamped log with filters and
    capacity), `sim/recorder.js` (channel registry, integer tick cadence, standard flight
    channels, CSV/JSON export), `sim/propulsion.js` (S07 engine state machines, S07 actuator
    model on both gimbal axes, feed tick, starvation shutdown, engine command handlers),
    `sim/ascent-script.js` (open-loop pitch program + PD gimbal pilot, explicitly a test
    autopilot, not guidance), `vehicle/feed-binding.js` (stage-domain tank/engine routing and
    live tank mass providers) and `assembly.setMassProvider`. Core gained gimbal input
    (`engineGimbal`), air-relative dynamic pressure, `max_q`/`clamps_released`/`liftoff`
    events, `flightState()` and `coreCommandHandlers()`. The scripted F9B5 ascent reaches
    staging conditions at T+152 s (84.2 km, 2751 m/s, max-Q 36.1 kPa at T+64 s), is
    bit-identical across runs and replays bit-identically from the command log. Tests:
    `npm test` 720/720 (55 files); constants 59 files/0 problems; boundaries 53 files/
    0 problems. S12 is done.

-   **S13:** Staging is delivered. `sim/separation.js` turns a subtree into an independent body
    (root pose from the parent transform, rigid-body velocity field about the parent COM, parent
    COM/r/v re-derived so the root pose does not move, optional pusher impulse, feed tank rebind,
    propulsion runtime migration) and checks total mass and linear momentum before/after every
    cut (`massErrorRel`, `momentumErrorRel` thrown above 1e-9). `planSeparation()` covers both
    shapes in the data: root-leaves (F9/FH continue below the dropped stage tag, so the interstage
    stays with the booster) and children-leave (FH side boosters, fairing halves).
    `sim/selfchecks.js` checks the S11 body contract, unit quaternions, assembly-vs-body mass
    (stale cache detection) and feed tank bounds, and throws on the first failing tick.
    `runAscent`'s rig grew `runStagedAscent()` + `--staged-ascent`: burn-driven staging from the
    vehicle data, upper-stage ignition script, fairing split 8 s after upper-stage ignition, and
    self-checks every 8 ticks. F9B5 separates upper stack + two fairing halves at T+152.4 s and
    T+160.4 s (4 bodies); Falcon Heavy drops both side boosters, the core and the fairing
    (5 separations, 6 bodies). Worst momentum error 2.7e-16 (F9) / 4.5e-17 (FH), mass error
    ~2e-16; every self-check passes. Tests: `npm test` 731/731 (58 files); constants 61 files/
    0 problems; boundaries 55 files/0 problems. S13 is done.

-   **S14a:** Ground contact is delivered. `sim/contact.js` builds leg and hull contact points from
    the part tree (`legSet` geometry and resolved-engine exit planes), applies a per-point
    spring-damper with regularised Coulomb friction, and emits `touchdown`, `landed` and `crash`
    (hull contact, too fast vertically/horizontally, tilt, leg overload, tip-over). The core adds
    `body.contact` forces to thrust and aero. `runBoosterDrop()` + `--drop-test` empty the tanks,
    place the booster above a landing-zone deck and let contact physics run: legs deployed settles
    upright (206 ticks, peak leg load 628 kN, no crash); legs up crashes with `hull_contact`; a
    3 m drop crashes with `vertical_speed`. The leg data now places deployed pads below the aft
    plane (10 m strut at 0.64 rad; basis recorded in the part's calibration note). Tests:
    `npm test` 736/736 (59 files); constants 62 files/0; boundaries 56 files/0.
    S14b adds `sim/controls.js`: one actuator per leg set and per grid fin (S07 model,
    CONTROL limits), `legs.deploy`/`gridfin.set`/`rcs.set` commands with strict payloads, the S07
    `rcsWrench` for the current duties, and a flat-plate grid-fin normal force (2*pi per rad on the
    fin's normal reference area) along the fin's tangential direction. The mean leg position is
    `body.legsDeploy`, which a contact model can read through `deploy: () => body.legsDeploy`.
    Tests cover deployment to the stop with contact geometry following, fin torque sign, the RCS
    wrench matching the S07 result, and handler-side refusals. `npm test` 741/741 (60 files);
    constants 63/0; boundaries 57/0. S14 is done.

-   **S15:** Debug/productivity tools are delivered in the core. `sim/snapshot.js` captures and
    restores the full mutable state (tick/theta0, body r/v/q/w and mass properties, flight flags,
    pad-hold constraint by site id, contact detection state, plus contributors for the propulsion
    plant, feed tanks, command bus, event log, ascent script and per-body control actuators), with
    `createQuicksave()` as the named checkpoint store. Restore verifies the assembly-vs-snapshot
    mass and refuses a different body set; a saved attitude is copied exactly (re-normalising
    moved the last bits). `sim/fastforward.js` runs the same core to a tick or +X s, stops on the
    first requested event, emits planet-view samples and offers a worker job entry plus
    `createTimeControls()` (pause/single-step/0.1x-100x). `sim/cheat.js` edits body state, tick,
    fuel, engine state and sends cheat commands, setting `sim.cheated` and logging a `cheat`
    event; runner summaries report `cheated`. `sim/scenarios.js` adds pad, mid-ascent, apogee,
    entry interface, orbit (circular speed from EARTH.GM) and landing approach, with
    `createScenarioWorld()`/`runScenario()` and `--scenario`/`--list-scenarios`. Tests:
    `npm test` 759/759 (64 files); constants 67 files/0; boundaries 61 files/0. S15 is done.
-   **S16:** Render core is delivered as `src/render/` with Three.js (r187) as the project's only
    runtime dependency; the core stays clean because check-boundaries lets only `render`/`ui`
    import packages. `floating-origin.js` (pure focus-relative frame), `mesh-specs.js` (pure part
    tree -> shape/pose/material specs) and `vehicle-view.js` (THREE meshes, fleet sync, per-body
    groups on staging, plume stub), `earth.js` (sphere, additive atmosphere shader, texture hook,
    tangent ocean plane), `sky.js` (dome, Sun/Moon discs from the ephemeris, directional light),
    `scene.js` (render world, camera, quality, resize, frame loop), `quality.js` (low/medium/high)
    and `palette.js`. `demo/render.html` + `demo/render.js` is a pad-view harness (not the S18 UI).
    Tests: 777/777 (67 files); constants 76 files/0; boundaries 70 files/0. S16 is done.

-   **S17:** Cameras, local view and planet view are delivered in `src/render/`. `orbit.js` is pure
    two-body Kepler element extraction from (r, v) (circular/ellipse/parabola/hyperbola), in-plane
    path sampling and sphere-crossing intersections. `camera-rigs.js` is a pure registry of the
    nine planned rigs (chase, pad, booster-follow, onboard, ground, droneship, orbit, free,
    cinematic) with a site-frame-to-ECI helper, focus-relative poses and a THREE pose applier;
    ground rigs require an explicit ECI site frame. `local-view.js` is the constrained close-in
    orbit camera (azimuth/elevation, zoom clamped to 12-3000 m, snapshot/restore). `planet-view.js`
    draws per-body arrows (scaled by view distance), trails (quality point budget, dedup by tick),
    osculating orbit lines and ground/atmosphere crossing rings, and ingests `fastForward` planet
    samples so it stays live while the simulation is advanced off-screen. `scene.js` integrates
    them: `setCameraRig`/`clearCameraRig`/`setCameraContext`/`updateCamera` and `world.planet`, with
    `sync` applying the active rig and updating a visible planet view. `demo/render.html`/`render.js`
    gained camera buttons, local-view drag/wheel and a planet toggle. Tests: `npm test` 793/793
    (71 files); constants 80 files/0 problems; boundaries 74 files/0 problems. S17 is done.

-   **S18:** Full-control UI framework is delivered as pure models plus one thin page. `ui/panel-registry.js`
    (14 panels with group/dock/order/phone metadata), `ui/layout.js` (dock/float/collapse/hide/
    reorder, export/import, the five workspace presets, phone tab-bar data and the 720 px breakpoint),
    `ui/theme.js` (dark tokens rendered as CSS variables), `ui/sim-panels.js` (14 panel descriptors +
    5 workspaces), `ui/sim-world.js` (the browser twin of `createScenarioWorld`: feed, plant, controls,
    contact, bus, events, recorder, cheat, quicksave, scenarios), `ui/command-deck.js`
    (capability-driven engines/stages/legs/fins/RCS/separable/fairing pairs with clamped commands),
    `ui/fueling-panel.js` (fraction-based master/per-tank), `ui/environment-panel.js`
    (wind/atmosphere/slosh, restart flag), `ui/time-panel.js` (scales, pause/step, fast-forward),
    `ui/cheat-panel.js` and `ui/quicksave-panel.js`. `DEFAULTS.ui` gained
    `phoneBreakpointPx`, `graphPoints` and `timelineRows`. S18 is done.

-   **S19:** Telemetry, graphs, body cards and the full page are delivered. `ui/telemetry.js`
    (channel registry + formatting), `ui/graphs.js` (spike-preserving decimation and SVG paths),
    `ui/body-cards.js` (auto-open new bodies, focus/follow/camera), `ui/event-timeline.js` (T+ labels
    and severity), `ui/glossary.js`, `ui/export.js` (CSV/JSON/layout downloads), `ui/dom.js`,
    `ui/panel-views.js` (all 14 panel renderers) and `ui/sim-app.js` (world + render + local/planet
    view + fast-forward + docked/phone layout + phase-aware panels). `ui/pages/sim-full.html` is the
    entry page. S19 is done.

-   **S20:** Fleet pages are delivered. `ui/fleet/parts-editor.js` (schema -> SI-validated forms),
    `ui/fleet/stack-document.js` (mass blocks, radial boosters, engine layouts, real-builder preview,
    export/import) and `ui/fleet/fleet-store.js` (stacks, payloads, missions, part overrides, fly URL,
    localStorage cache); `ui/pages/fleet.html` + `fleet.js` render Parts, Stack builder, Payloads,
    Missions ("Fly this") and Data export/import. Custom blocks carry a user-entered mass (honest
    limitation: no wall-thickness build for them). S20 is done.

-   **S21:** Base scenery and sim-minimal are delivered. `render/scenery.js` builds pad decks, towers,
    landing-zone discs, droneship decks and base blocks from the sites registry (pure spec builder +
    THREE view), places them through the floating origin and site ENU frame, and supports togglable
    show-off vehicles standing on pads. `ui/mission.js` centralises the fleet mission/vehicle merge.
    `ui/pages/sim-minimal.html` + `sim-minimal.js` is the dark public-style telemetry page (T+,
    altitude/speed/vertical speed/mass, stage status, launch button, pause/step, nine cameras, planet,
    quality), using the same world and render core as sim-full. The sim-full camera panel gained base
    scenery and showoff-vehicle toggles. S21 is done.

-   **S22 (in progress):** Validation deliverables are in place. `tests/reference/ascent.test.mjs`
    freezes the F9B5/FH mass table, burn thrust/Δv, max-Q timing, peak dynamic pressure and staging
    timeline; `tests/reference/landing.test.mjs` freezes the booster drop plus leg-only, upright,
    no-crash/no-bounce and leg-load sanity checks. Values are this model's own run (tolerance 1e-4
    relative, exact ticks), not an independent measurement. `tools/measure-sim-perf.mjs` reports
    headless throughput. Measured on this VM (Node 24.22.1, 3 runs, median): F9B5 ascent to 400 s
    5068 ms (12193 ticks, 2.4k ticks/s), F9B5 staged ascent to 240 s 11839 ms (19200 ticks, 1.6k
    ticks/s), FH staged ascent to 240 s 29197 ms (19200 ticks, 0.7k ticks/s), booster drop 31 ms
    (206 ticks); RSS 389 MiB, heap 62 MiB. No calibration residual needed retuning: the reference
    numbers reproduce the stored calibration/mass table within 1e-4. Browser checks in the cloud
    VM: sim-full renders the pad view with panels (60 meshes, ~29 fps at 'low', 0.75 px ratio),
    fleet renders Parts and Stack builder, sim-minimal launches and flies (chase camera, T+16 s,
    1.6 km, 157 m/s). Preparing the manual-flight checklist exposed four UI-world wiring gaps, now
    fixed: `createSimWorld` never registered the S08b feed hook (engines ignited but drew no
    propellant), never registered the S13 separation/fairing handlers, and attached the ground
    contact patch at launch pads (a spurious `crash` fired the moment the clamps released); the
    deck's per-part "Separate" list also pointed at the wrong subtrees (an FH side booster was not
    selectable). The world now ticks `plant.feedTick`, wires `separation.handlers`, keeps contact
    for landing zones/droneships only, and the deck plans stage drops from the vehicle burn plan
    (`s1` for F9B5; `sl-b + sr-b`, then `core` for FH) through `planSeparation`. Headless deck
    flights reach liftoff at T+4.01 s, starvation at T+153.88 s, separate the upper stack
    (`<vehicle>-upper`), relight `s2` and split the fairing for both vehicles. S22 stays in
    progress until the user manual-flies F9B5 and FH end-to-end and signs off (the step's own
    "done when").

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

### S12 --- integration limits and modelling choices

-   The ascent script is an M1 verification pilot, not guidance: it reads the true state, uses
    a fixed time-based pitch program and a PD gimbal law, and never estimates anything. GNC (M2)
    replaces it.
-   Merlin 1D startup/shutdown transient durations and gimbal limits are 'legacy' records in
    `engine-data.js`. The S10 vehicle data now sets `acceptLegacy: true` for the F9 stage-1
    engine mount, with the basis recorded in the data file. They are knowingly used for flight
    control and stay flagged as legacy in the engine record.
-   Merlin 1D design O/F is not established in its engine record. The feed wiring uses the S08b
    explicit opt-in `mixtureRatio: { source: 'propellant-reference' }` (the propellant catalog's
    Merlin/EIA overall-engine reference); the feed reports it as `propellant-reference`.
-   One feed system serves the engine parts of the bodies stepped by one propulsion plant
    (single-vehicle scope). Multi-body routing/ownership is S13 work.
-   Engine thrust is evaluated at the flow the engine reached in this tick's actuator stage; the
    feed charges exactly that flow. Propellant draw changes COM/inertia every tick, so mass
    properties are recomputed each tick during a burn (measured: ~5.5 s for the full 152 s F9B5
    ascent on Node 24, including aero).
-   Throttle and gimbal commands apply immediately to their targets (engine ramp rates and
    actuator rate/accel limits still shape the motion). Valve lag, min impulse and gimbal
    hysteresis remain unmodelled.
-   `max_q` is emitted at the first decrease of air-relative dynamic pressure after a rise; no
    windowing/hysteresis is applied. Liftoff is the first positive ground-relative vertical
    speed after clamp release (no contact model yet, S14).
-   The scripted ascent uses full throttle throughout; the real F9 throttle bucket through max-Q
    is not modelled.

### S14 --- contact and control-hardware limits and modelling choices

-   Surfaces are flat local ENU patches at the site's geodetic height (pad, landing zone, static
    droneship deck). Earth curvature over a touchdown footprint and droneship heave/pitch are not
    modelled; the sea surface is the WGS84 ellipsoid, as elsewhere.
-   The leg spring is k = landingLoad / CONTACT.legStrokeM from each leg part's own rated load, and
    damping is 2 zeta sqrt(k m_eff) with m_eff = body mass / leg count. Hull contact uses
    CONTACT.hullStiffnessNPerM and is always a crash (the legs are the only intended interface).
-   Friction is Coulomb with a regularisation speed (CONTACT.frictionSpeedMps); below it the force
    is proportional to slip, so a body at rest sees no spurious sideways force.
-   The F9 leg parameters were corrected for contact: legLength 10 m and deployedTilt 0.64 rad
    (previously 7.5 m / 0.9 rad, which left the pads 2.8 m above the aft plane). The basis is in the
    part's calibration note; no published F9 leg kinematics were found, so this is an assumption.
-   Legs-up landings are reported through hull contact at the engine exit planes; engine crush,
    leg stroke limits and buckling are not modelled beyond the overload force check.
-   The drop test uses an empty-tank vehicle (no propellant mass) and zero aero; it is a contact
    test, not a landing guidance demo.
-   Leg and fin actuator envelopes are assumptions (CONTROL): legs 0.35/s and 1/s^2, fins
    +-0.35 rad at 1.5 rad/s and 20 rad/s^2. Deployment/deflection is rate/accel limited by the S07
    model; hinge locks, leg stroke limits and fin stall are not modelled.
-   The grid-fin force model is a control-sign flat plate (q * A_normal * 2*pi * delta along the
    station's tangential direction). It is not validated grid-fin aerodynamics (no lattice
    interference, transonic or hinge-moment data), and the fin's own drag/lift is not added to
    the S09 aero forces; only the commanded control force is.
-   RCS wrenches are evaluated at vacuum: the cold-gas thruster records have no established nozzle
    exit area and `engineThrust` refuses Pa > 0 without it. Cold-gas thrust is pressure-independent
    in this model. PWM/valve dynamics stay unmodelled (the S07 RCS contract already says so).
-   Controls are per body; a separated part keeps its own actuators and duties. No guidance
    layer uses them yet (M2).

### S15 --- snapshot, fast-forward and scenario limits

-   Snapshots hold state, not the world: assemblies, sites, wind and ephemeris are rebuilt by the
    caller, and `restoreSnapshot` requires a simulation that already has the same body ids (it
    refuses a different set and cross-checks the assembly mass). A pad-hold body needs its site id
    in the snapshot and a resolver at restore (`resolveSite`, a sites registry, or the site frame).
-   Recorder rows are an output log and are not captured; a restored run samples from the restored
    tick. Multi-body staged-ascent orchestration (phase counter, pending separation, fairing timer)
    lives in `runStagedAscent`'s closure, so snapshots taken from a rig capture the physics and
    subsystems but not that runner bookkeeping; move it into a controller object before relying on
    mid-staging checkpoints.
-   Scenario presets are coarse, deterministic starting states (site-relative altitude/speed,
    pitch from vertical toward site east, fuel fraction, leg command), not flown trajectories or
    guidance products. The landing approach has no landing burn, so an unpowered drop from there is
    a hard impact by design; it starts the approach, it does not demonstrate a soft landing.
-   `orbit` uses the circular speed about a spherical Earth at the preset altitude
    (`sqrt(EARTH.GM / (EARTH.a + altitude))`); the ECI state is then propagated by the normal core,
    so J2 and drag act on it. It is not a fitted orbital insertion.
-   Fast-forward is synchronous in this step (the same core in a loop). `runFastForwardJob` is the
    JSON-safe entry a Worker can call, but no Worker is started here; planet-view samples are
    position/velocity/mass/altitude/speed only (trails and osculating elements are S17).
-   Time controls change how many integer ticks one `advance(realSeconds)` call performs and carry
    the fractional remainder; the physics never sees a variable dt.

### S16 --- render core limits and visual assumptions

-   No GPU/phone measurement was possible here. The demo renders in the cloud browser (45-46 fps at
    'low', 50 meshes / 12,662 triangles in that browser), but the plan's "60 fps on a mid phone"
    target is NOT verified; it needs a real device. Frame time is dominated by the browser's GL
    backend, not by a measured phone profile.
-   No Earth texture is shipped. The Earth is a flat-colour sphere with `setTexture()` hooks for a
    day map (and the atmosphere is a rim shader, not scattering). Texture/asset sourcing stays an
    open question from Plan §15; the scene must keep working without network assets.
-   Visual approximations in `mesh-specs.js`: engine nozzle length (1.6 x exit radius; data has the
    exit area only), stowed legs (folded down along the body; physics defines no stowed foot
    points), RCS block and payload outer shapes (fixed 0.7 m box / 1.2 m x 2.5 m cylinder). Tanks
    and fairings are lathes from their real radii, dome heights and ring fraction.
-   The plume is a stub: an additive cone scaled by mass-flow fraction, no expansion, Mach discs,
    lighting or aero interaction. 'low' disables it.
-   Legs are posed at their build-time deploy fraction. There is no live leg animation in S16; a
    deploy command needs a rebuild or a per-leg pivot update (S18 controls). The demo holds the
    vehicle on the pad with no simulation stepping.
-   Cameras are S17: the render world has one PerspectiveCamera and the caller places it. There is
    no chase/orbit rig, no planet-scale LOD, and `describe()` counts are the only built-in stats.
-   `demo/render.js` loads the vehicle from raw JSON with `buildVehicle`, not through the fleet
    data/store (S20); it is a render harness, not an app route.

### S17 --- camera and planet-view limits

-   No browser/GPU check was possible in this session: the rigs, local view, planet view and the
    demo wiring are covered by headless Node tests only. The demo has not been rendered or
    screenshot-checked here; frame rate and visual quality remain unverified.
-   Planet-view orbit lines are the two-body osculating path from (r, v): no drag, J2, Earth
    rotation or third bodies. They are a display product, not a propagation of the state.
-   Sphere-crossing markers use a spherical Earth at the mean radius and the atmosphere at the
    US76 table top (86 km). Earth oblateness and the non-spherical geoid are intentionally ignored,
    consistent with the two-body model.
-   A circular orbit has no periapsis and no distinct sphere crossing, so `sphereIntersections`
    returns [] and the planet view shows no ground/atmosphere rings for it even when its radius is
    inside a shell. Elliptical and open orbits show up to two markers per shell.
-   Trail points can be fed from live ticks or fast-forward samples; both are de-duplicated by tick
    per body, and the trail buffer keeps the newest `quality.trailPoints` points. The trail is a
    render aid, not recorded telemetry (the S12 recorder remains authoritative).
-   `pad`, `ground` and `droneship` rigs need a site frame resolved to ECI (`siteFrameAtEci`) and
    the matching Earth rotation angle; the render world does not resolve sites itself. `free` is
    caller-driven, `cinematic` advances only by the `phaseRad`/`timeS` the caller supplies, and the
    local view is a controller rather than a rig id (the demo implements the mode).
-   Camera far plane was raised from 2e7 m to 5e8 m for planet-scale zoom. The logarithmic depth
    buffer was already enabled; no visual depth-precision check was made.
-   Planet markers and crossing rings disable depth testing so they remain visible through the
    Earth; marker size is a visual fraction of the view distance (1 %, minimum 25 m), not a true
    vehicle size.

### S18–S22 --- UI, scenery and validation limits

-   No GPU/phone visual verification: the cloud VM browser was checked at 'low' quality on a desktop
    GL backend. The Plan's mid-phone 60 fps target remains unverified; no touch/phone-size pass was
    done beyond the layout model's 720 px tab-bar logic (headless tests only).
-   sim-full/sim-minimal render the live simulation, but no manual end-to-end flight (F9B5 and FH,
    pad to landing/insertion) was flown in the browser. The S22 acceptance (user manual flights and
    sign-off) is still pending; the pages are wired, not user-accepted.
-   Base scenery is visual only: procedural boxes/cylinders from the site type, not S06 structures
    and not attached to the physics. Droneship decks are static (no heave/pitch); the Plan §15
    droneship-motion question is resolved for M1 as a static deck. Show-off vehicles are scenery and
    are not simulated bodies.
-   The custom stack builder's blocks use a user-entered mass instead of a wall-thickness build; the
    preview height is the sum of block lengths, and only engine layouts with shipped data are offered.
-   Mission "Fly this" carries a custom stack's vehicle data through the same fleet document in
    localStorage; clearing browser storage loses unsaved fleet/mission data (export is the backup).
-   Reference values are a regression baseline produced by this model; they do not prove agreement
    with flight data. The 1e-4 tolerance catches data/physics edits, not model error, and the
    landing hardware checks are sanity bounds on the leg model, not certification.
-   Performance numbers are headless Node only (no render loop); scene frame rate depends on the
    browser GPU and was only spot-checked in the cloud VM.

### S13 --- staging limits and modelling choices

-   Stage timing is propellant-driven, not a flight profile: the next burn's `dropBefore` tags
    separate when the current burn's tanks reach `propellantEndFraction` (1%) of their initial load.
    The runner does not model core throttling, so on Falcon Heavy the centre core empties together
    with the boosters and separates one tick after them (T+152.4 s / T+152.5 s). A real profile
    (booster separation at ~T+140 s, core at ~T+190 s) needs the S12 script or a future guidance
    layer to command throttle buckets; the separation code itself does not change.
-   Separation has no contact/collision model and no separation springs: the optional `impulse`
    pusher is available but the staged runner passes none, so parts part with the parent's
    rigid-body velocity (relative speed 0). Gap/jettison dynamics, tip-off rates and plume loads
    are out of scope for M1.
-   Detached bodies keep their parent's angular velocity and COM frame; the parent's new COM is
    re-derived from the remaining assembly and its r/v are recomputed so the root pose is
    continuous (checked in `tests/sim/separation.test.mjs`).
-   The fairing splits a fixed 8 s after upper-stage ignition, regardless of altitude/q; the
    real constraint (q-alpha and altitude) is S22 validation work.
-   `propellant.starvation` is emitted once per starvation episode per engine (re-armed when the
    feed delivers again) instead of every tick of the shutdown transient.
-   The staged run stops at `maxTicks` or when the last burn's tanks are empty; the CLI default is
    200 s, so the F9 upper stage is still burning when it stops. Orbit insertion and SECO are not
    modelled yet (S22).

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

### 2026-12-07 · S22 · phone-width control-room layout fix

Did: at phone width the Command deck panel (452 px) filled the whole phone sheet and pushed the Bodies
panel below the fold, with a nested scroll trap between the panel body and the sheet. The phone media
query now caps `.panel-body` to 260 px (overriding the 420 px theme token that is injected after the
static sheet rules), keeps the sheet at 78 vh, and the top-bar vehicle name no longer wraps. Both the
Command deck and Bodies panels now fit in the sheet without scrolling for the Vehicle tab. Verified at
320 x 568 and 375 x 812: no horizontal overflow, top bar 47 px.

FH full staging run (launch → fairing split) verified in the browser: side boosters separate at
T+~13 s ("New body: fh-s1-skirt, fh-sr-skirt"), core stage at T+~14 s ("New body: fh-upper"), fairing
split at T+~17 s ("New body: fh-upper-fairing-b, fh-upper-fairing-a"). Final state: 6 bodies
(fh, fh-sl-skirt, fh-sr-skirt, fh-upper, fh-upper-fairing-a/b), 6 render groups (boosters 21 specs,
upper 7, fairing halves 1 each, core 21), 0 crashes; meshes rebuilt per body after every cut.
Screenshots: fh-stage1-boosters.png, fh-stage2-core.png, fh-stage3-fairing.png.

### 2026-12-07 · S22 · staging visual fix: rebuild a body mesh when its assembly changes

Did: checking the FH pad and staging preview exposed one more render bug. `render/vehicle-view.js`
cached one mesh group per body and never rebuilt it when that body's assembly changed, so after a
separation the core kept drawing the detached side boosters while the new booster bodies drew them a
second time. `createFleetView` now stamps `assembly.revision` on each group and rebuilds (removes and
disposes, then recreates) the group when the revision changes; a test detaches a fairing half from a
live pad assembly and asserts the group is replaced, the cached group is gone from the scene and the
detached half is no longer drawn.

Visual check: FH pad (1440x900, side-on local view) renders three distinct columns - two side
boosters with their own ogive nose cones and 21 meshes each, plus the core with 21 core-prefixed
meshes (73 total). After `Launch` and `separateStages(0)` the preview has three bodies
`fh`, `fh-sl-skirt`, `fh-sr-skirt`; the core group now has 27 parts / 30 specs with no booster tank
ids, each booster 18 parts / 21 specs with no core tank ids, and the deck offers only `core` next,
0 crashes. The boosters leave the follow-cam frame within seconds (261 m from the core after ~3 s of
continued core thrust); focus them through the Bodies panel. Tests: `npm test` 846/846, constants
111/0, boundaries 101/0.

### 2026-12-07 · S22 · Falcon 9 visuals, pad ground complex, multipage index, control-room shell

Did: the vehicle no longer reads as a stack of separate tanks. `render/mesh-specs.js` draws every tank
as its smooth outer skin (the domed ends are internal structure) and stows the landing legs flush with
the aft plane, and `render/palette.js` now uses the Block 5 look: white painted body and fairing, black
composite interstage and legs, dark engine bells. `render/vehicle-view.js` places each body group at
the root (aft) origin, `r - R(q) comRoot`, instead of at the COM; the group had been drawn one COM
offset too high (the same offset `demo/render.js` already assumed). `sim/scenarios.js` now lifts a held
body by the loaded COM so the root stands on the deck instead of sinking the vehicle ~22 m into the
ground, and takes a `padHeightM` (the launch-mount deck) passed through `ui/sim-world.js`. The scenery
is a ground complex: a 30 km ground disc, concrete apron, pad plate, launch mount, flame trench, a
lattice service tower (4 posts, 6 rings, 2 arms) and three lightning masts, with matching ground at
landing zones; `sceneryDeckHeightM()` reports the deck. `ui/sim-app.js` now computes the floating origin
once per frame before scenery and fleet, removing the one-frame ground/vehicle offset that made the pad
slide against the rocket, and if `scenery.sync()` omits its origin/theta it reuses the last frame. It
also keeps the moon/sun sky but raises the ambient/hemisphere fill so the white body reads white in
shade at the low preset.

Multipage: a new root `index.html` is the project landing page (hero, page cards, vehicle summaries and
quick-launch table); every sim page links back to it. The control room gained a mission shell: identity
(vehicle, site), a five-workspace tab bar, one-click **Launch** (ignite the first stage, release the
clamps, through deck/bus), **Restart**, a live flight strip (phase, altitude, speed, vertical speed,
mass, clock) and a better first-visit default (the Ascent workspace instead of all 14 panels); docked
panels no longer shrink and clip inside a rail.

Checks: `npm test` 845/845 (84 files), constants 111/0, boundaries 101/0. Browser (cloud preview,
desktop 1440x900): F9B5 pad renders with 174 meshes (ground complex + lattice tower), no error overlay;
one-click launch produced clamps release, ignition, max-Q, startup complete and liftoff at T+8.8 s,
0 crashes, 260 m at T+19 s. FH pad renders (242 meshes, 63 parts). The index page and the flight strip
were viewed. Phone-width layout and the full manual F9B5/FH end-to-end flights are still the user's
acceptance step; changes after the pushed S22 commit are uncommitted.

### 2026-12-07 · S22 · launch regression tests, FH core gating, browser smoke launch

Did: `tests/ui/sim-world.test.mjs` now pins the two weaknesses the checklist exposed: after a real
`Ignite` + `Release clamps` through the deck, propellant mass must fall (549687.8 -> 549236.3 kg in 80
ticks) and the pad launch must log `liftoff` with zero `crash` events (the pad keeps `contact = null`);
a second case flies FH with the live bus and asserts the deck offers only `sl-b + sr-b` until both
side boosters have actually left, then only `core` (root-leaves to `fh-upper`), then nothing.
`ui/command-deck.js` `separationPlans()` now skips drop groups whose parts are already gone and
stops at the first pending group, so a staged core drop cannot be fired before its boosters. Tests:
`npm test` 843/843 (84 files); constants 111/0; boundaries 101/0. Browser smoke (cloud preview,
F9B5 pad, real deck buttons + 2 x T+10 s): timeline shows ignition, clamps released, max Q, startup
complete, liftoff, 0 crashes, altitude 858 m, no error overlay. The user's manual end-to-end flights
and sign-off are still pending; changes are uncommitted.

### 2026-12-07 · S22 · manual-flight wiring fixes found while writing the sign-off checklist

Did: `ui/sim-world.js` now passes `plant.feedTick` as the core's feed hook and registers
`separation.handlers` on the bus, so the browser world consumes propellant and can stage; a launch
pad no longer gets the ground contact patch (its engine exits sit below the deck, which produced a
false `crash` at clamp release), while landing zones and droneships keep it. `ui/command-deck.js`
gained `separationGroups` plus `stageSeparations()`/`separateStages()`: drop plans come from
`planSeparation` over the vehicle's `burns[].dropBefore` tags (supplied by `ui/sim-app.js`), so F9B5
drops `s2-skirt` to `<vehicle>-upper` and FH drops both whole side boosters before the core, instead
of the old per-part `separable` list (which would have detached only an FH nosecone). `ui/panel-views.js`
uses a stage select with a "Separate stage" button. Tests: added stage-plan and live-world
separation cases; `npm test` 841/841 (84 files); constants 111/0; boundaries 101/0. Verified
headlessly for F9B5 and FH: liftoff T+4.01 s, max-Q, starvation T+153.88 s, stage drops, `s2`
relight and fairing split. Browser flight not repeated here. Next: user manual flights and sign-off.

### 2026-12-06 · S18–S22 · full-control UI, fleet, scenery, validation

Did: added the UI model layer (`panel-registry`, `layout`, `theme`, `sim-panels`, `sim-world`,
`command-deck`, `fueling-panel`, `environment-panel`, `time-panel`, `cheat-panel`, `quicksave-panel`),
the telemetry layer (`telemetry`, `graphs`, `body-cards`, `event-timeline`, `glossary`, `export`),
the DOM layer (`dom`, `panel-views`, `sim-app`) and `pages/sim-full.html`; the fleet layer
(`fleet/parts-editor`, `fleet/stack-document`, `fleet/fleet-store`) and `pages/fleet.html` +
`fleet.js`; `render/scenery.js`, `ui/mission.js` and `pages/sim-minimal.html` + `sim-minimal.js`;
`tests/reference/ascent.test.mjs`, `tests/reference/landing.test.mjs` and
`tools/measure-sim-perf.mjs`. `DEFAULTS.ui` gained `phoneBreakpointPx`, `graphPoints`,
`timelineRows`. Contracts: sim-full uses `createSimWorld` (same wiring as `createScenarioWorld`) and
the S16/S17 render world; scenery adds no physics; the core stays headless and DOM-free. Fixed an
S21 initialization-order bug in sim-minimal (`setCamera` ran before the controls element existed),
found by the cloud-browser check. Tests: `npm test` 839/839 (84 files, including 58 UI and 4
reference tests); constants 111 files/0; boundaries 101 files/0. Reference numbers are frozen in the
suite with source notes; no physics or data values changed, so no regression note is needed. Next:
user manual-flies F9B5 and FH end-to-end and signs off M1; the annotated tag `m1-complete` is on the
final commit. Not done here: phone/GPU visual verification.

### 2026-12-06 · S17 · cameras, local view, planet view

Did: added `render/orbit.js` (Kepler elements, path sampling, sphere crossings), `render/camera-rigs.js`
(nine pure rigs, site ECI frame, pose application), `render/local-view.js` (clamped orbit camera) and
`render/planet-view.js` (arrows, trails, osculating orbit lines, ground/atmosphere rings, fast-forward
sample ingest); `scene.js` now owns rig state and the planet view; the demo gained camera modes, local
drag/wheel and a planet toggle. Contracts: RenderWorld gained `setCameraRig`, `clearCameraRig`,
`setCameraContext`, `updateCamera`, `cameraRig` and `planet`; the default (no rig) path is unchanged.
Tests: `npm test` 793/793 (71 files); constants 80 files/0; boundaries 74 files/0. Next: S18 UI framework.
Not done here: browser/phone render check of the demo.

### 2026-12-06 · S16 · render core

Did: added Three.js (`three` ^0.187.0 with a lockfile; the only runtime dependency) and `src/render/`:
pure `floating-origin.js` (focus-relative render frame with exact round-trip), `mesh-specs.js`
(part tree -> cylinder/frustum/ogive-lathe/tank-lathe/engine/leg/fin/RCS/payload specs, ring
fractions, leg deployment) and `palette.js`; THREE layers `vehicle-view.js` (geometry cache, one
Group per body, staging creates/disposes groups, engine plume stub, quality-driven shadows/FX),
`earth.js` (sphere, atmosphere shader, texture hook, tangent ocean plane), `sky.js` (dome, Sun/Moon
discs and directional light from `world/ephemeris`), `scene.js` (render world, camera, quality
application, resize, injected-clock frame loop) and `quality.js` (low/medium/high preset table).
Added `demo/render.html` + `demo/render.js` as a pad-view harness. Fixed a quaternion-order bug found
by bbox inspection (core [w,x,y,z] -> THREE (x,y,z,w)); fairing halves now use the part pose turn
only, not an extra sector offset. Test change: `tests/runner/run.test.mjs` now allows exactly the
`three` dependency (it previously asserted none) while still forbidding dev dependencies. Verified:
`npm test` 777/777 (67 files); constants OK (76 files); boundaries OK (70 files); `git diff --check`
OK; demo renders F9B5 on the pad in the cloud browser (screenshot checked), but the mid-phone 60 fps
target is unverified. Next: S17 cameras.

### 2026-12-06 · S15 · snapshots, fast-forward, cheat, scenarios

Did: added `sim/snapshot.js` (capture/restore of the full mutable state, built-in contributors for
propulsion/feed/bus/events/script/controls, `createQuicksave`, mass cross-check), `sim/fastforward.js`
(to-tick/+X s driver, event stop, planet samples, worker job entry, time controls),
`sim/cheat.js` (flagged state edits + cheat commands), `sim/scenarios.js` (six presets) and
`createScenarioWorld()`/`runScenario()` + `--scenario`/`--list-scenarios` in the runner. Subsystem
support: `bus.snapshot/restore`, `EventLog.snapshot/restore`, plant `capture/restore`, controls
`capture/restore`, contact `capture/restore`, ascent-script `snapshot/restore`, feed
`captureTanks/restoreTanks` (exact tank state, no mass round-trip), `sim.cheated`. Snapshots are
bit-identical on continuation for a powered ascent and for legs/contact; fast-forward matches a
live run. Tests: `npm test` 759/759 (64 files); constants 67/0; boundaries 61/0. Next: S16 render
core.

### 2026-12-06 · S14b · legs deploy, per-fin grid fins, 3D RCS

Did: added `sim/controls.js` (S07 actuators for leg sets and grid fins, per-fin `gridfin.set`,
leg `legs.deploy`, `rcs.set` duties through `rcsWrench`, grid-fin normal force from dynamic
pressure), `CONTROL` constants, the `legs.deploy`/`gridfin.set`/`rcs.set` bus commands, core
`body.controls` force contribution, and `tests/sim/controls.test.mjs`. Contact models can follow
the deployment actuator (`deploy` may be a function). Tests: `npm test` 741/741 (60 files);
constants 63/0; boundaries 57/0. Next: S15 snapshots, cheat, fast-forward, scenarios.

### 2026-12-06 · S14a · ground contact, touchdown/crash detection, scripted drop

Did: added `sim/contact.js` (leg/hull contact points from part data, spring-damper + regularised
friction, touchdown/landed/crash events, `landingReport`, `attachContact`); the core adds
`body.contact` forces to thrust/aero; parts now carry their resolved `params` and `geometry`
(`stack-builder` + `assembly.js`), which contact reads; added `CONTACT` constants, the leg data
correction, `runBoosterDrop()` + `--drop-test`/`--deploy`/`--drop-height`, and
`tests/sim/contact.test.mjs`. Tests: `npm test` 736/736 (59 files); constants 62/0; boundaries
56/0. Next: S14b (legs deploy actuators, per-fin grid fins, 3D RCS).

### 2026-12-06 · S13 · separation, multi-body, staged ascents, self-checks

Did: added `sim/separation.js` (subtree → body with rigid-body kinematics, momentum/mass checks,
feed rebind, engine migration, `planSeparation`), `sim/selfchecks.js` (body/assembly/feed checks,
throwing hook) and `plant.moveEngines`; the bus gained validated `stage.separate` and
`fairing.split` commands; `runStagedAscent()` + `--staged-ascent` fly F9B5 and Falcon Heavy through
every separation in the vehicle data, with an upper-stage ignition script and an 8 s fairing timer.
Contracts: a cut keeps the parent root pose fixed (parent COM/r/v re-derived), detached velocity =
parent rigid-body field at its COM, and no mass or momentum is created. Tests: `npm test` 731/731
(58 files); constants 61/0; boundaries 55/0. Next: S14 landing hardware and contact.

### 2026-12-06 · S12 · command bus, events, recorder, feed wiring, scripted ascent

Did: added `sim/{bus,events,recorder,propulsion,ascent-script}.js`,
`vehicle/feed-binding.js` and `assembly.setMassProvider`; core gained gimbal input,
dynamic-pressure telemetry, max-Q/liftoff/clamp events, `flightState()` and core command
handlers; runner gained `runAscent()` and `--ascent` flags. Contracts: commands are
`{type, tick, source, payload}` applied at the tick start by the `commands` stage; engine
transients/gimbals run in `actuators`, feed in `feed`; `engineGimbal` returns `{pitch,yaw}`
with `+pitch` tilting thrust toward body +X (so a below-COM engine yaws the nose toward -X).
Tests: `npm test` 720/720 (55 files); constants 59/0; boundaries 53/0. Next: S13 staging and
multi-body.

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
