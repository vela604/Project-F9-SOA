# ARCHITECTURE MAP — Project-F9-SOA

**Snapshot:** branch `project-z`, commit `b6e5c0c` (`m1-complete`) + the `[M1-FIX-1]` working tree (real-browser stabilization + 3D visual fixes; uncommitted until Gemini audits `[L18]` and the user verifies visually).
**Mirror:** regenerated with `npm run bridge:sync` (now includes `web/*.html` as `web__*.txt`; see `mirror_code/MANIFEST.txt` for the exact file list, sizes and sha256).
**Verification at this snapshot:** targeted mobile regression `node tests/run.mjs s16 && node tests/run.mjs s17 && node tests/run.mjs s20 && node tests/run.mjs s21 && node tests/run.mjs s22` all green (S16 6/6, S17 5/5, S20 9/9, S21 5/5, S22 8/8 including the new browser-safety audit), `npm run check` constants 103 files / 0 problems, boundaries 97 files / 0 problems. Milestone **M1 (Simulator) is 100% complete (tag `m1-complete`)**; M2 remains paused until the real-browser M1-FIX-1 verification is clean. The full `npm test` suite is deliberately not run during Termux/mobile sessions (speed rule); the last full-suite run before S15 was 740/740.

This document is the map Gemini reads before reviewing. `MANIFEST.txt` in `mirror_code/` is authoritative for the exact snapshot: it lists every mirrored file, its source path, byte size and sha256.

---

## 1. What the project is

`Project-F9-SOA` is a from-scratch 3D, 6-DOF rocket simulator. It is not a renderer with physics
bolted on: the simulation core is headless, deterministic and fully testable in Node, and the
eventual UI (Three.js) will consume the same core.

Milestone **M1 (Simulator)** is being built in numbered steps S01–S22 (S11 is complete). The
vehicle is data-driven: Falcon 9 Block 5, Falcon Heavy and a legacy Falcon 9 are described in
`data/vehicles/f9-vehicles.json`; the builder assembles them from part definitions and catalogs.
Nothing in the code identifies a vehicle, engine or part by name; capabilities and data drive
behaviour.

Core design principles (from `PnI/PROJECT-F9_3D_PLAN.md`):

- Physics in ECI; no rotating-frame pseudo-forces are added to the equations.
- One source of truth for every physical constant (`src/config/constants.js`); no magic numbers.
- Parts carry capabilities; vehicle behaviour emerges from the assembly tree, not from id checks.
- Deterministic fixed-tick execution: no `Math.random`, no `Date`, fixed iteration order,
  `Float64Array` state.
- Debug and verification are first-class: canonical state hash, headless runner, boundary and
  constant checkers, integrator measurement tool.

---

## 2. How to run and verify

| Command | Purpose |
| --- | --- |
| `npm test` | Full suite: `tests/run.mjs` discovers and runs every `*.test.mjs`. |
| `npm run check` | `check-constants` (literal/constant policy) + `check-boundaries` (import direction). |
| `node src/sim/runner-node.js --help` | Headless vehicle run; prints one stable JSON object. |
| `node src/sim/runner-node.js --free --ticks 800` | 10 s free-flight run from the pad position. |
| `node tools/measure-integrators.mjs` | Integrator drift measurements behind decision D-S11-1. |
| `npm run bridge:sync` | Refresh `mirror_code/`, manifest, protocol copy; prune duplicate Gemini replies. |
| `node tools/serve.mjs` | Static file server for tools/diagnostics. |

The runner's output includes `hash` (`hashState`), which makes determinism regressions visible.

---

## 3. Repository layout

```
Project-F9-SOA/
├── GEMINI_OPENCODE_SYMBIOSIS.md   bridge protocol (copied to the Drive bridge)
├── package.json                   ESM project, test/check/runner scripts
├── README.md
├── scripts/
│   ├── gemini_bridge_sync.mjs     Drive mirror + manifest + reply pruning
│   └── gemini_bridge_sync.cmd     Windows wrapper
├── src/
│   ├── config/                    constants, units
│   ├── math/                      vec3, mat3, quat, geometry, integrators, interp, prng, stats
│   ├── frames/                    WGS84 ellipsoid, ECI/ECEF/geodetic/site frames
│   ├── world/                     Earth, US76 atmosphere, gravity, wind, ephemeris, sites
│   ├── parts/                     schema, provenance, registry, materials, propellants,
│   │                              actuators, engines, layouts, RCS, aero surfaces, thermal,
│   │                              structures, tanks, mass layers
│   ├── vehicle/                   assembly tree, mass properties, feed system, stack builder,
│   │                              vehicle aero, report
│   ├── render/                    S16–S17 view layer: floating origin, quality presets, procedural
│   │                              vehicle meshes, plumes, Earth/sky, debug overlays, nine-camera
│   │                              rig, local/planet view, osculating orbit math, engine, S21
│   │                              data-driven base scenery, and the S22 procedural PBR/Earth
│   │                              texture generator (textures.js)
│   ├── ui/                        S18–S19 mission-control UI: headless panel registry, layout
│   │                              manager (five presets, phone mode, JSON), command router,
│   │                              telemetry/graph/glossary core, eleven panels, dark theme,
│   │                              responsive DOM shell, S21 SpaceX-minimal broadcast shell
│   │                              └── fleet/               S20 fleet pages: parts editor, stack
│   │                                                  builder, payloads, missions, launch handoff
│   └── sim/                      state, fixed-tick core, aero binding, bus, events, recorder,
│                                     S12 flight session, headless runner, S14 landing hardware
│                                     (contact.js, hardware.js)
├── data/
│   ├── sites.json                 launch/landing sites
│   ├── parts/f9b5-structures.json structure definitions
│   └── vehicles/f9-vehicles.json  F9B5, FH, legacy vehicle stacks
├── web/
│   ├── s16-preview.html           standalone Three.js verification page (`npm run serve`)
│   ├── fleet.html                 S20 fleet workspace: parts / stack / payloads / missions
│   ├── sim-minimal.html           S21 SpaceX-minimal broadcast launch page (`?launch=1` handoff)
│   └── sim-full.html              S18 mission-control page: loads the six panels + engine
├── tests/                         mirror of src structure + shared harness/helpers
├── tools/                         checkers, integrator measurement, static server, lexer
└── PnI/                           plan, implementation steps, state, protocol, workflow
                                    (mirrored: *.md only; PnI/tools is not mirrored)
```

`PnI/*.md` is mirrored so Gemini can read the original plan, decision log, state and open issues
directly; `PnI/tools/` and other non-Markdown files are not mirrored. The bridge map is the concise,
reviewable summary.

---

## 4. Layering and dependency direction

Dependencies point downward only; `tools/check-boundaries.mjs` enforces this.

```
tests / tools / scripts
        │
        ▼
      src/sim          (state, core, aero binding, runner)
        │
        ▼
    src/vehicle        (assembly, massprops, feed, stack builder, aero, report)
        │
        ▼
     src/parts         (schema, provenance, catalogs, part physics)
        │
        ▼
   src/world  ──►  src/frames  ──►  src/math  ──►  src/config
```

Key concrete edges:

- `sim/core.js` imports `math/quat`, `math/mat3`, `math/integrators`, `frames/frames`,
  `world/gravity`, `world/atmosphere-us76`, `world/wind`, `parts/engines`, `sim/state`.
- `sim/state.js` imports only `config/constants` + `math/quat` + `math/mat3`.
- `sim/aero-binding.js` imports `vehicle/aero.js` and adds no physics.
- `sim/bus.js` imports `config/constants.js` only: the truth-isolation boundary GNC is allowed to import.
  It never imports `sim/state.js`, `sim/core.js` or `vehicle/*` (enforced by `check-boundaries`).
- `sim/events.js` imports `config/constants`, `frames/frames`, `world/atmosphere-us76`, `world/wind`.
- `sim/recorder.js` imports `config/constants` and `sim/events.js` (for `measureBody`).
- `sim/session.js` wires `sim/bus.js`, `sim/events.js`, `sim/recorder.js` and `parts/{engines,actuators}`
  into the core hooks; it imports no vehicle/truth module itself.
- `vehicle/aero.js` imports `math/quat`, `config/constants`, `parts/aero-surfaces`.
- `vehicle/stack-builder.js` imports `vehicle/assembly`, `vehicle/massprops`, and part builders
  (`structures`, `tanks`, `engine-layouts`, `engines`, `propellants`, `rcs`, `rcs-data`,
  `aero-surfaces`).
- `parts/*` may import `math/*` and `config/*`; they never import `vehicle/*` or `sim/*`.
- `frames/frames.js` imports `math/mat3`, `frames/ellipsoid`, `config/units`, `config/constants`.
- `world/wind.js` imports `math/interp`, `math/mat3`, `math/prng`, `frames/frames`.
- `render/*` (S16–S17) is a view layer outside the core chain: it may import `config`, `math`, `frames`,
  `world`, `parts`, `vehicle`, `sim` and other `render` files, and it never imports `ui`. No core
  file imports `render` (both directions are enforced by `check-boundaries`). Three.js is **not** a
  package dependency: every factory receives the namespace as an argument, so the modules have zero
  top-level `'three'` import and run headless under Node.
- `ui/*` (S18) is the outermost layer: it may import `config`, `math`, `frames`, `world`, `parts`,
  `vehicle`, `sim`, `render` and other `ui` files. Nothing imports `ui`, and the headless core
  (`panel-registry.js`, `layouts.js`, `controller.js`) has no DOM/window dependency — only
  `dom-shell.js`, the panel render functions, `fleet-shell.js` and `minimal-shell.js` touch the
  document, and only at call time.
- `render/scenery.js` (S21) is part of the render layer: it may import `frames` and `sim/events`
  (for `measureBody`) and receives `THREE` by injection. It is read-only on `sim.state` and never
  imports `ui`; `check-boundaries` enforces both directions.

Node-only file I/O is confined to `src/sim/runner-node.js`, `src/world/sites-node.js` and `tools/`.

---

## 5. Module reference

### `src/config`

| File | Responsibility |
| --- | --- |
| `constants.js` | Physical constants (Earth, J2, US76 tables, atmosphere, solar), `SIM_HZ=80`, `DT=1/80`, `GUIDANCE_HZ=80`, `TICKS`/`SECONDS`, defaults and tolerances. Single source of truth. |
| `units.js` | SI conversions, display units, temperature helpers. |

### `src/math`

| File | Responsibility |
| --- | --- |
| `vec3.js` | 3-vector operations on plain arrays / typed arrays. |
| `mat3.js` | 3×3 row-major matrix ops, rotations, skew, outer, parallel-axis, inversion. |
| `quat.js` | Unit quaternions `[w,x,y,z]`, rotation, derivatives, body-rate integration, conversion to/from matrices and Euler angles. |
| `geometry.js` | Bodies of revolution (cylinder, frustum, ogive, dome, ring), Gauss–Legendre, volume/area, mass-property combination and subtraction. |
| `integrators.js` | Euler, semi-implicit Euler, velocity Verlet, generic RK4, quaternion renormalisation, reusable workspace. |
| `interp.js` | Clamped 1D/2D table lookup, slopes, smoothstep. |
| `prng.js` | Deterministic seeded PRNG and string hashing (wind turbulence). |
| `stats.js` | Running statistics, quantiles, correlation, histogram. |

### `src/frames`

| File | Responsibility |
| --- | --- |
| `ellipsoid.js` | WGS84 geometry: radii of curvature, geocentric latitude/radius. |
| `frames.js` | ECI ↔ ECEF ↔ geodetic ↔ site ENU, Earth rotation angle/rate, site frame creation, position/vector/velocity transforms. |

### `src/world`

| File | Responsibility |
| --- | --- |
| `earth.js` | Earth-derived convenience values (circular/escape velocity, periods, ground speed). |
| `atmosphere-us76.js` | US Standard Atmosphere 1976 with isothermal extrapolation above 86 km; density, pressure, temperature, sound speed, Sutherland viscosity. |
| `gravity.js` | Central + J2 acceleration and potential. |
| `wind.js` | Steady/shear/turbulent wind modes, ENU→ECEF, co-rotating air velocity in ECI. |
| `ephemeris.js` | Low-precision Sun/Moon direction, angular radius, illumination, sidereal angle, Julian date. |
| `sites.js` | Site registry/schema, site frames, ocean-area and surface-distance helpers. |
| `sites-node.js` | Node-only JSON loader for `data/sites.json`. |

### `src/parts`

| File | Responsibility |
| --- | --- |
| `schema.js` | Parameter schema definition/validation, units, defaults, error formatting. |
| `provenance.js` | Quantity provenance/confidence/derivation, literature vs estimate vs legacy, SI conversion. |
| `registry.js` | Part registry keyed by stable ids. |
| `materials.js` | Material catalog and reference resolution. |
| `propellants.js` | Propellant catalog, bulk/gas density, mass fractions, volume and mixture split. |
| `actuators.js` | Actuator kinds/domains, envelope limits, rate/step state, settling. |
| `engines.js` | Engine definitions, state, ambient-pressure thrust/mass flow, gimbal specs, ignition bookkeeping, capability resolution. |
| `engine-data.js` | Merlin/Raptor engine data with literature URLs and provenance. |
| `engine-layout-data.js` | Octaweb/radial/side-booster layout definitions. |
| `engine-layouts.js` | Layout validation, slot geometry, groups/rings, centroid, engine-part builder. |
| `rcs.js` | RCS layout builder, wrench from commands, separation pusher. |
| `rcs-data.js` | Generic GN2 ACS reference layout. |
| `aero-data.js` | Coefficient sources and axisymmetric/plate profile tables. |
| `aero-surfaces.js` | Aero-surface primitives, coefficient tables, gap/domain policies, per-surface load evaluation and evidence flags. |
| `thermal.js` | Thermal nodes, material specific heat, stagnation heating correlations, emissivity/limit reports. |
| `structures.js` | Structure part builder and mass report from geometry/materials. |
| `tanks.js` | Tank geometry, propellant state, mass properties, dome membrane forces. |
| `mass-layers.js` | 3-layer mass report assembly, residuals, formatting. |

### `src/vehicle`

| File | Responsibility |
| --- | --- |
| `assembly.js` | Assembly tree: parts, transforms, attachment/detachment, stable ids, revision counter. |
| `massprops.js` | Local/aggregate mass properties, parallel-axis transforms, inertia validation, cached aggregation. |
| `feed.js` | Per-tank bipropellant feed: demand/allocation, starvation, crossfeed, loading, mass-cache invalidation. |
| `stack-builder.js` | Data-driven vehicle construction: stacks, attachments, templates, engine layouts, tanks, RCS, aero surfaces. Parts the data marks `aero: false` keep their geometry as `capabilities.shroudedAeroSurface` (latent) instead of an active surface (G12). |
| `aero.js` | Aggregate vehicle force/moment from every aero surface; drag/lift, optional coefficients, centre of pressure. |
| `vehicle-report.js` | Vehicle summary: mass, height, thrust, burn, stage breakdown. |

### `src/sim`

| File | Responsibility |
| --- | --- |
| `state.js` | `SimState`/body model, id/state validation, mass-property refresh with scale-aware inertia symmetry, COM/root transform, canonical 64-bit FNV state hash (tick, theta0, id, r, v, q, w, mass, COM, inertia). |
| `core.js` | Fixed-tick pipeline, environment evaluation, force/torque assembly, 2-axis gimbal thrust deflection with slot gating, feed delivered-fraction scaling, KDK translation + RK4 rotation, COM/root kinematic pad hold, hooks. |
| `aero-binding.js` | Adapts `computeVehicleAero` to the `core.js` aero contract (force/moment about the COM). |
| `bus.js` | Typed, tick-stamped, source-tagged command queue; validation on enqueue; stable `(tick, seq)` drain; append-only replay log; no truth imports. Quaternion commands are normalised idempotently so a replayed log is bit-identical (G9). |
| `events.js` | Append-only event log plus per-tick physics detector (max-Q, apogee, entry interface, touchdown, staging conditions, `liftoff`) and `measureBody`. `verticalSpeedMps` is the geodetic Up projection (G10). |
| `recorder.js` | Telemetry channel registry on the 80 Hz grid, carried-forward slow channels, CSV/JSON export, standard body channels. |
| `session.js` | S12 flight session: command drain/apply, engine state machines, gimbal actuators with envelope/rate/accel limits, feed tick + delivery/starvation latch, `startup_complete`/`start_aborted` and `meco` events, `attitude.set`/`pitchBody` `qRel` sync for `padHold`, events and recorder hooks. S13 adds `stage.separate`/`fairing.split`, an `activeBody` that follows a lower-stage separation, and per-separation conservation records. G13: every engine steps with the ambient pressure of the body that currently owns its part (one lookup per body per tick) and a re-lit stage records a new `meco` (`cutoffs` counter) instead of staying latched. S14: installs `createHardwareController()` (legs, grid fins, RCS) and the contact controller; `legs.deploy`/`fin.deflect`/`rcs.fire` handled in `applyCommand()`, actuators stepped in `hookActuators()`, contact outcomes edge-triggered in `hookEvents()`, and `sim.config.rcs`/`sim.config.contact` wired to `assembleForces`. |
| `contact.js` | S14 contact physics: `querySurface()` (droneship/launchPad/landingZone/ocean/ground), `contactPointsForBody()` (hull skirt ring + deployed leg feet), mass-scaled spring-damper + regularised Coulomb friction stable at 80 Hz (`SIM_HZ`), ocean buoyancy/drag, and `ContactTracker` with edge-triggered touchdown/landed/crash/tip-over/splashdown. |
| `hardware.js` | S14 landing hardware controller: landing leg actuators (`legs.deploy`, `legDeployFraction()`, `legsLocked()`), per-fin grid-fin actuators (`fin.deflect`, `finDeflections()`), 3D RCS layout & wrench adapter with the `rcs.js`↔assembly axis permutation and cold-gas `Ae=null` data trap (`computeRcsWrench()`). |
| `selfchecks.js` | S13 run-time health checks: finite body state, unit quaternion, positive mass, non-negative tanks, plus promotion of separation conservation failures into one report (`assertSelfChecks` throws). |
| `separation.js` | S13 rigid-body separation: subtree detach into a new body, parent/child COM recomputation and inherited velocity field, equal-and-opposite impulse (pusher data hooks), stage/fairing predicates, total-mass/momentum conservation checks with magnitude-scaled tolerances. G12: `unshroudAeroSurface()` promotes a latent surface when its shroud leaves (detached piece root; fairing host and its children). |
| `ascent.js` | G9 open-loop scripted ascent: pitch programme, staged throttle commands, MECO detection, and deterministic replay of the recorded command log (`runScriptedAscent`/`replayScriptedAscent`). S13 `runSeparatedAscent` continues through staging, Falcon Heavy side-booster drop, core separation and fairing split from the vehicle's `burns` data. G14: `burns[].consumeFraction` drives the boost-phase throttle (FH core down to 0.55, back to 1 after the drop), a booster separates on its propellant reserve (the scripted tick is the latest the script waits), and a burn lit at liftoff ends on its own propellant budget instead of the boost-phase gate. Pure sim; data loading stays in `runner-node.js`. |
| `runner-node.js` | Loads data, builds a vehicle, creates the sim, runs ticks, prints stable JSON with hash. `--ascent` selects the G9 scripted ascent; `--ascent --separations` selects the S13 multi-body continuation. |
| `snapshot.js` | S15 quick-save/quick-load: frozen JSON snapshot stamped with `hashState`; restores tick/theta0, body r/v/q/w + mass properties + pad-hold constraint, full feed tank states, session state and verifies the hash (throws `SnapshotError('hash_mismatch')` on any silent divergence). |
| `cheat.js` | S15 auditable state mutators: `cheatSetFuel` (master or per-tank), `cheatTeleportToSite` (exact Earth-relative ENU placement/attitude), `cheatSetOrbit` (Keplerian r/v, prograde +Z), `cheatSetAttitude`; each appends a `cheat` event. |
| `fastforward.js` | S15 deterministic fast-forward: `fastForward` fixed-tick loop with `maxTicks`, `stopOnEvent`, `stopWhen`, progress; `fastForwardYielding` chunked async wrapper with the same final tick/hash. |
| `scenarios.js` | S15 scenario factory (`pad-ready`, `mid-ascent`, `staging-gate`, `apogee`, `entry-interface`, `orbit`, `landing-approach`). Pure ES module: the caller supplies parsed vehicle data and the sites registry; each rig includes body, feed, sim, flight session, hardware and contact wiring. S18: the returned rig also exposes the parsed `data`/`sites` so the mission controller can rebuild scenarios for `loadScenario` without a second loader. |

### `src/render` (S16–S17 view layer)

| File | Responsibility |
| --- | --- |
| `floating-origin.js` | Float64 ECI → Three.js Y-up bridge: `Q_ECI_TO_THREE`, `setOrigin`, `eciToRenderPos`, `eciDirToRenderDir`, `eciQuatToRenderQuat` (writes Three's `[x,y,z,w]` order), exact WGS84 `localUpRender`. Three.js-free. |
| `quality.js` | `QUALITY_PRESETS` (`low`/`medium`/`high`/`ultra`) and `resolveQuality` (named preset + per-knob overrides). |
| `orbit-math.js` | S17 pure Float64 two-body Kepler solver: `computeOsculatingOrbit` (energy, eccentricity vector, conic class, Ap/Pe, atmosphere/ground sphere intersections, orthonormal perifocal basis, radial guard) and `sampleOsculatingOrbit` (eccentric-anomaly ellipses, capped hyperbola/parabola arcs). Three.js-free. |
| `cameras.js` | S17 nine-mode rig (`CAMERA_MODES`) with local 8 m–50 km and planet 500 m–80,000 km zoom envelopes, ENU-horizon chase, pad/droneship/ground site anchors, onboard body-frame mount, inertial orbit, free camera and deterministic cinematic sweep; owns pointer/wheel listeners and exposes `state`/`setMode`/`setViewMode`/`setDistance`/`moveFree`. |
| `planet-view.js` | S17 local/planet visibility, per-body orbit lines colour-coded by role, focus markers (Ap/Pe, atmosphere entry/exit, ground impact), bounded per-body ECI trails with `recordSample` (fast-forward hook), `clearTrails`, and a distance-scaled velocity arrow. |
| `vehicle-mesh.js` | Procedural part-tree mesh builder (tanks, cylinders, frustums, full/half ogives, leg pivots, engines, grid fins, generic bodies) plus `createVehicleMeshManager` which spawns one mesh per body, rebuilds only when the assembly node set changes, and disposes removed bodies. `updateArticulation` applies live leg/fin/gimbal state. S22 adds the 1:1 detail tiers: twin raceways and soot/clean PBR hull materials, Octaweb bulkhead + gussets + hold-down lugs, interstage pusher/actuator/RCS pods, telescopic A-frame legs with pistons/footpads/upper struts, perforated waffle grid fins with serrated teeth at high/ultra, parabolic Rao `LatheGeometry` bells with turbopump ducts + cooling rings + data-driven MVac niobium ribs, and detailed fairing half seams/ribs. `createVehicleMeshManager.setDetailLevel` rebuilds stale rigs on the next sync. **M1-FIX-1:** engine `LatheGeometry` profiles ascend in `y` (outward normals) with `DoubleSide` engine/niobium materials; legs build upward (`+Z`) and deploy outward/downward through an inboard azimuth frame; grid fins are a hollow 4-bar perimeter frame with open waffle cells. |
| `textures.js` | S22 procedural PBR and Earth texture generator (no network assets, seeded PRNG, `null` fallback in headless Node): `createHullTextures` (cryogenic white + weld seams + raceway stripe + reentry soot + a crisp vertical `F A L C O N   9` wordmark and USA-flag emblem — M1-FIX-1 replaced the random dark rectangle/red stripe; albedo/roughness/bump), `createCarbonWeaveTextures`, `createEarthTextures` (simplified continent polygons, bathymetry, deserts/forests/ice, glossy-ocean roughness, night city lights) and `createCloudTexture` (ITCZ + cyclone + polar cloud bands). Textures are created through the injected `THREE.CanvasTexture`. |
| `plume.js` | Additive two-layer engine plumes (hot core + expanding outer cone) driven by `massFlowFraction × deliveredFraction` and ambient pressure, deterministic tick flicker, plus RCS cold-gas puffs. S22 adds four glowing Mach-diamond shock nodes per engine that fade as the plume expands, a nozzle exit glow disc, an up-to-4.2× vacuum plume widening and an orange-amber → pale-violet colour transition. |
| `earth-sky.js` | WGS84 Earth sphere, GLSL Fresnel atmosphere, seeded starfield, ephemeris Sun/Moon, sun/hemisphere/ambient lights, and a near-ground ocean/pad patch aligned with the local geodetic up. S22 upgrades the surface to realistic procedural Earth maps (continents, bathymetry, ocean roughness, night city lights), adds a rotating 3D cloud deck, and replaces the atmosphere shader with a view-dependent Rayleigh/Mie limb + sunset-terminator glow. **M1-FIX-1:** the local pad disc sits at `-0.35 m` and the ocean patch at `-1.2 m` (never burying the launch complex); the sun light is a 220 m near light with a `±70 m` shadow frustum; a brighter hemisphere fill and an altitude/sun-based deep-space→Florida-blue background blend give real daytime launch visuals. |
| `debug-overlays.js` | Six toggles (COM, body axes, velocity, thrust, aero, wireframe) with colour-coded arrows/markers. |
| `scene.js` | `createRenderEngine`: `WebGLRenderer` with a logarithmic depth buffer, `Scene`, `PerspectiveCamera`, floating origin, vehicle/plume/earth/overlay managers, the S17 camera rig, planet view and the S21 scenery manager. `sync`/`setFocusBody`/`setQuality`/`setOverlays`/`setCameraMode`/`setViewMode`/`getOrbitElements`/`setSceneryOptions`/`getSceneryOptions`/`resize`/`getStats`/`dispose`; the S16/S17 surface stays backward compatible. |
| `scenery.js` | S21 data-driven base scenery: walks `sites.sites` and builds each site by `site.type` — launch pads (38 m apron, pedestal + flame trench, 66 m strongback, 4×78 m lightning masts, tank farm, toggleable showoff Falcon), landing zones (45 m pad, painted 34 m ring, central X, 4 floodlights) and droneships (91×52×4.5 m barge, hazard deck strips, deck target ring + X, 4 containers, blast shield). Groups are placed through the floating origin, oriented by the site ENU basis + heading (local X = East′, Y = Up′, Z = -North′) and culled above `cullAltitudeM`. `update`/`setOptions`/`getOptions`/`setQuality`/`getSiteGroup`/`listSiteIds`/`dispose`. Injected `THREE`, read-only on `sim.state`. |

### `src/ui` (S18–S19 mission-control layer)

| File | Responsibility |
| --- | --- |
| `panel-registry.js` | Headless, frozen registry: `DOCK_ZONES` (`left`/`right`/`bottom`/`float`), `createPanelRegistry` with `register`/`get`/`has`/`list`/`byCategory`/`createInitialLayout`, spec validation and typed `UiError` (shared by layouts/controller). No DOM. |
| `layouts.js` | `LAYOUT_VERSION=1`; dock/float/collapse/visibility/reorder state, five workspace presets (`ascent`, `staging`, `landing`, `orbit`, `debug`) with `PRESET_CONFIG` overlay flags, phone auto mode via `setViewportWidth`/`setLayoutMode`, `activeSheet`, versioned JSON `exportJson`/`importJson`, optional storage persistence and `subscribe`. No DOM. |
| `controller.js` | `createMissionController`: the UI's only door into the sim. Command-deck actions (throttle/ignite/shutdown/gimbal/clamps/staging/fairing/legs/grid fins/RCS) all enqueue typed `session.bus` commands with `source: 'manual'`; `TIME_SCALES`, master/per-tank fueling, environment (wind + ISA offset), play/pause/step/`advanceFrame`/`runFastForward`, `quicksave`/`quickload`, camera/view/quality delegation, auditable cheats, `loadScenario` and the S19 telemetry/event/export surface (`getTelemetryChannels`, `getTelemetryLatest`, `getBodiesSummary`, `getEvents`, `exportRecorderCSV/JSON`, `clearRecorder`, `followBody`). Read paths never mutate sim state. No DOM. |
| `telemetry-store.js` | S19 single source of truth over `session.recorder`: idempotent 12-channel registration with active-body resolution, `NaN`/`Infinity` guards, `formatMetric`, frozen per-body cards, live-row reader, `createBodyWatcher` (auto-opens `bodies` on separation) and category/search timeline filtering. No DOM. |
| `graph-math.js` | S19 pure graph math: `extractSeries` (window + deterministic stride downsample keeping first/last), `computeSeriesBounds` (finite min/max with flat-line guard) and `mapPointsToViewport`. No DOM. |
| `glossary-data.js` | S19 `GLOSSARY_ENTRIES` (16 frozen aerospace terms) and case-insensitive `searchGlossary`. No DOM. |
| `dom-shell.js` | `mountControlRoom`: top mission bar, docked/floating panels, phone tab-bar + bottom sheet, preset/export/import/reset controls, S19 body-watcher auto-open and a throttled HUD refresh. The only module that mounts DOM nodes. |
| `theme.css` | Dark, dense, phone-first control-room styling (docks, panels, controls, tab-bar, sheet, telemetry grids, graph canvas, body cards, timeline badges, glossary, safe-area insets). |
| `panels/dom.js` | Tiny DOM control helpers (`el`, `section`, `button`, `slider`, `select`, `checkbox`, `badge`), resolved through `container.ownerDocument` so panel modules stay importable in Node. |
| `panels/command-deck.js` | Engine target/throttle, ignite/shutdown, gimbal, arm-gated stage/fairing separation, leg deploy, grid-fin collective and RCS. |
| `panels/fueling.js` | Master load plus one slider per tank, with wet/propellant/dry mass totals. |
| `panels/environment.js` | Wind model/speed/azimuth, ISA temperature offset and slosh reserved toggle. |
| `panels/time-controls.js` | Clock, play/pause, single-tick step, ten time-scale buttons, event-stopped fast-forward and quicksave/quickload JSON. |
| `panels/camera-view.js` | Nine camera modes, local/planet view, focus body, quality preset/knobs and the six debug overlays. |
| `panels/cheat-scenario.js` | Vehicle/scenario switch, teleport, circular/elliptic orbit set and instant fuel — all routed through `src/sim/cheat.js`. |
| `panels/telemetry.js` | S19 Flight/Orbit/Vehicle readouts from recorder channels via `formatMetric`. |
| `panels/graphs.js` | S19 multi-channel canvas plot with channel pills, All/30/60/180 s windows and a latest-value legend. |
| `panels/bodies.js` | S19 live per-body cards (role, altitude, speed, mass, propellant, contact, orbit) plus Focus/Follow/Onboard camera actions. |
| `panels/timeline.js` | S19 category-filtered event log with `T+` badges and recorder CSV/CSV+units/JSON export + clear. |
| `panels/glossary.js` | S19 searchable aerospace glossary. |
| `panels/index.js` | `DEFAULT_PANELS` (11 panels) and `registerDefaultPanels(registry)`. |

### `src/ui/fleet` (S20 fleet pages)

| File | Responsibility |
| --- | --- |
| `part-editor.js` | S20 schema-driven parts editor core: `buildSchemaFields` (typed descriptors from a part's `params` schema, with catalog-backed `ref` options), `validatePartParams` (range/unit validation with optional display units) and `previewPartMass` (live mass + centre-of-mass preview). Owns the shared `FleetError` type (`code` + `message`) used by every S20 module. No DOM. |
| `stack-editor.js` | S20 stack-builder core: `cloneVehicleData`, `listStackTree` (recursive stack/attachment tree), `mutateStack` (immutable `add-item`/`remove-item`/`move-item`/`add-attachment`/`update-item`), `injectPayloadIntoVehicle` and `evaluateVehicleStack` (builds the vehicle and summarises mass, height, TWR(SL) and Δv). Re-exports the shared `FleetError`; imports only `vehicle/stack-builder.js` and `vehicle/vehicle-report.js`. No DOM. |
| `mission-store.js` | S20 fleet catalogue: `createFleetStore` (custom parts, vehicles, payloads and missions over the shipped `baseData`), `listStructures`/`listVehicles`/`getTemplates` (shipped catalogue + custom overrides), `resolveVehicleData` (merges custom data for the sim), `buildLaunchHandoff`/`saveLaunchHandoff` (versioned `f9soa.launch.v1` bundle), `loadLaunchHandoff`/`createControllerFromHandoff` (the `?launch=1` entry point) and JSON export/import. No DOM. |
| `fleet-shell.js` | S20 DOM shell: `mountFleetPage` renders the four slides — Parts Editor, Stack Builder, Payloads, Missions — plus the nav bar (slide tabs, Export/Import JSON), flash messages and the "Fly This" launch button. Returns `{ root, setSlide, destroy, currentSlide }`. It is the only S20 module that touches the DOM. |
| `fleet.css` | Fleet page styling: nav/tabs, two-column panels, part forms, stack tree, payload/mission cards and the flash banner. |

### `src/ui` S21 additions

| File | Responsibility |
| --- | --- |
| `minimal-shell.js` | S21 `mountMinimalShell({ root, controller, renderEngine, initialMissionTitle })`: the full-bleed SpaceX-broadcast launch page. Top-left brand strip (mission title, vehicle badge, hidden CHEATED badge), top-right control pill (play/pause, one-click Launch → `ignite` + `releaseClamps`, stage separation, legs, seven camera modes, Local/Planet, four quality presets, scenery/showoff toggles, HUD collapse, links to Control Room and Fleet) and the bottom telemetry bar (SPEED km/h + m/s, ALTITUDE km + m, T+/T- clock, phase pill, six milestone pills lit from `session.events`). All flight actions route through the controller as manual bus commands. Returns `{ refresh, setHudVisible, isHudVisible, destroy }`. |
| `minimal.css` | S21 broadcast theme: obsidian glass overlays (`rgba(8,11,16,0.72)` + `backdrop-filter`), 1px hairlines, tabular-mono readouts, a single cyan accent, a floating HUD restore button and phone-first responsive stacking. |

### `tools`

`check-constants.mjs` (no magic physical literals), `check-boundaries.mjs` (import direction),
`lib/js-lex.mjs` (lexer used by the checkers), `lib/files.mjs` (file discovery), `measure-integrators.mjs`
(integrator drift evidence), `patch-engine-propellant-id.mjs` (one-off data migration),
`serve.mjs` (static server).

### `tests`

`tests/sim/s15.test.mjs` adds the S15 suite (5 tests: mid-flight snapshot round-trip, landing
snapshot + fast-forward determinism, cheat tools, fast-forward sync/yielding equivalence, all seven
scenarios booting and stepping). Layout mirrors `src/` (`tests/math`, `tests/parts`, `tests/vehicle`,
`tests/sim`, `tests/world`, `tests/frames`, `tests/config`, `tests/tools`) with shared
`tests/harness.mjs`, `tests/helpers.mjs`, `tests/math/approx.mjs`, `tests/runner/run.test.mjs`.
S11 tests are `tests/sim/state.test.mjs`, `core.test.mjs`, `forces.test.mjs`,
`runner-node.test.mjs` and `tests/sim/helpers.mjs`; S12 is `tests/sim/s12.test.mjs`, which includes
the G9 ascent/replay, G10 geodetic vertical speed + liftoff, and G11 leg-symmetry acceptance tests.
S13 is `tests/sim/s13.test.mjs`: rigid-body split/conservation, equal-and-opposite impulse,
stage/fairing predicates, run-time self-checks, and the F9/FH multi-body ascents (FH includes
side-booster drop and core separation; F9 replays bit-identically through fairing split). The S13
post-review adds the G12 unshroud test, the G13 per-body pressure + MECO re-latch tests and the G14
FH throttle/cutoff test to the same file. S14 is `tests/sim/s14.test.mjs`: 7 acceptance tests
covering grid-fin detection/actuation, 3D RCS firing, leg deploy, and contact physics (touchdown,
landed, crash, tip-over, splashdown). S15 is `tests/sim/s15.test.mjs`: quickload bit-identity,
landing snapshot + fast-forward, cheats, sync/yielding fast-forward, and all seven scenarios.
`tests/render/s16.test.mjs` adds the S16 suite (6 tests) against the shared zero-dependency Three.js
stub: floating-origin precision/right-handedness, procedural meshes for F9B5 and FH, multi-body
spawn/rebuild/dispose, live articulation + plume scaling, quality presets/Earth rotation/ephemeris
units/overlays, and the two S15 carryovers (`scenarios.js` aero binding, `cheat.js` root anchor).
`tests/render/s17.test.mjs` adds the S17 suite (5 tests): osculating orbit accuracy (circular,
suborbital with atmosphere/ground intersections, hyperbolic escape, degenerate pad rest), all nine
camera modes resolving finite distinct viewpoints plus booster-follow/free, local/planet zoom and
visibility, fast-forward trail/element updates, and frozen mode registries. Both suites share
`tests/render/three-stub.mjs` (including a `Line`/`LineBasicMaterial` stub).
`tests/ui/s18.test.mjs` adds the S18 suite (11 tests): panel registry/dock/collapse/visibility/reorder
and validation, workspace presets and versioned JSON round-trip, phone mode/active sheet, every
manual command arriving on the bus with `source: 'manual'`, ignite+clamp liftoff with leg/fin
articulation, master-fuel mass update, event-stopped fast-forward feeding planet-view trails,
quicksave→quickload hash identity, audited cheats + scenario reload clearing `cheated`, and the two
S17 carryovers (droneship ground sites, `velocityArrow.setLength`). It runs fully headless (UI core
has no DOM).
`tests/ui/s19.test.mjs` adds the S19 suite (6 tests): idempotent 12-channel recorder registration with
finite guards on pad/orbit/hyperbolic states and byte-identical CSV/JSON latest-row values,
graph windowing/downsampling/flat-line bounds/viewport mapping, body cards + watcher auto-opening the
bodies panel on separation (with `followBody` focus/camera), timeline category/search filtering and
LF CSV export, and 16+ glossary terms with search plus safe metric formatting. A sixth test mounts
`mountControlRoom` against a tiny headless DOM stub and asserts the topbar, all 11 panels
(head/tools/body), telemetry rows, body-card metrics, graph pills and the phone sheet title are
really attached (the G22 regression guard). The pure core stays fully headless.
`tests/ui/s20.test.mjs` adds the S20 suite (9 tests): schema-driven part fields and unit validation,
part mass/COM preview, stack-tree expansion, immutable stack mutation (add/remove/move/attachment),
payload injection, live stack evaluation (mass, TWR, Δv), the fleet store (custom parts/vehicles,
payloads, missions, JSON export/import), the versioned launch handoff (`f9soa.launch.v1` →
`sim-full.html?launch=1` → `createControllerFromHandoff`) and a headless DOM-stub mount regression
that asserts all four slides, their panel bodies, the schema form inputs, the stack tree, the payload
and mission cards and the "Fly This" handler are really attached.
`tests/render/s21.test.mjs` adds the S21 suite (5 tests): data-driven scenery construction for every
site (pads with strongback/masts/tank farm/showoff, landing-zone target rings/X/floodlights,
droneship hull/hazard strips/containers/blast shield), floating-origin placement + heading alignment +
altitude culling through `engine.sync`/`setSceneryOptions`/`dispose`, the minimal broadcast shell
mounted against the fake DOM (brand/controls/telemetry bar, manual Launch commands, quality/camera/
scenery/showoff/HUD switches), the S20 carryover regression (no duplicate slide panels, `<select>`
catalog ids survive Save Part), and governance (scenery injects `THREE`, never imports `ui`, never
writes `sim.state`; the three `web/` pages link to one another).
`tests/render/s22.test.mjs` adds the S22 + M1 exit suite (5 tests): 1:1 Falcon 9 anatomy at `low` vs
`high` detail (raceways, Octaweb bulkhead, leg pistons/footpads/struts, waffle lattice + serrated
teeth, parabolic Rao bells + turbopump ducts, fairing seams, data-driven MVac niobium ribs, richer
high-tier mesh count), Mach-diamond vs vacuum plumes, the Earth cloud deck + terminator shader +
headless texture fallback, the S21 polish (flush pedestal + clamp arms, one-click Launch unpausing),
and the Milestone M1 end-to-end smoke test (fleet handoff → controller → ignite → quicksave →
quickload bit-identity → non-empty recorder CSV → NaN-free engine render).
`tests/render/s22-browser-audit.test.mjs` adds the `[M1-FIX-1]` browser-safety guard (3 tests): it
crawls the module graph of all four `web/*.html` entry points (inline module imports followed through
relative JS files) and asserts zero `node:*` specifiers, zero missing files and zero syntax errors;
it enqueues `fairing.split` + `stage.separate` on `pad-ready` and proves `stepSimulation()` survives
the active pad hold and logs two warning `separation_blocked` anomalies (while the direct
`session.splitFairing()` API still throws); and it pins the real-WebGL invariants (ascending
`DoubleSide` engine-bell lathes, upward-stowed legs that deploy outward/downward past horizontal,
hollow grid-fin perimeter frames with open lattice ribs, a ≤500 m sun light and a sub-zero pad disc).

---

## 6. Simulation tick — exact call map

`stepSimulation(sim)` in `src/sim/core.js`:

```
1. runHooks('commands')        S12 bus.drain(tick) -> applyCommand(); S13 stage.separate/fairing.split
                               detach bodies before the force loop sees them
2. runHooks('actuators')       S12 engine state machines + gimbal actuators
3. runHooks('feed')            S08b propellant draw -> sim.engineDelivery; starvation latch
4. for each body in state.bodies (insertion order):
     refreshMassProperties(body)   if assembly.revision changed (also during pad hold)
     if body.constraint.kind === 'padHold':
        applyPadHold(newTick)      kinematic site pin (COM or root anchor), zero ground-relative motion
     else:
        f = assembleForces(sim, body)
        integrateFree(sim, body, f)
     validateBody(body)
5. state.tick += 1
6. runHooks('events')          S12 max-Q/apogee/entry/touchdown/staging-conditions
7. runHooks('recorder')        gets the NEW tick state
```

`assembleForces` (all inputs evaluated **once**, at the start-of-tick state):

```
refreshMassProperties(body)                  if assembly.revision changed
evaluateEnvironment:
  theta = earthRotationAngle(tick, theta0)
  r_ecef = eciToEcef(r, theta)
  lla = ecefToGeodetic(r_ecef)
  atmosphere(atm, alt, deltaT)
  windAt(windEnu, wind, alt, t)
  windEnuToEcef / airVelocityEci             co-rotating air + Earth rate
  v_rel_eci = v_vehicle - v_air
  v_rel_body = R(q)^T v_rel_eci
gravityAcceleration(f.gravity, r, {j2})     central + J2, at the COM, no torque
for each engine part (capabilities.resolvedEngine):
  flow = config.engineInput(bodyId, partId, tick)        S12 engine state (massFlowFraction)
  delivered = sim.engineDelivery.get(partId) ?? 1        S12 feed deliveredFraction
  effective = flow * delivered                           G7: no phantom thrust
  if slot gimbals: u_local from config.gimbalInput(); u_root = R_engine u_local
  else: u_root = engine +Z column of pose.matrix
  T = engineThrust(engine, massFlowFraction=effective, ambientPressure)
  F = T * u_root, applied at part origin
  thrustTorque += (p_engine - comRoot) x F
if config.aero:
  { forceBody, momentBody } = config.aero(context)
  (src/sim/aero-binding.js -> vehicle/aero.js computeVehicleAero, momentReference = comRoot)
accelNonGravEci = R(q) * ((F_thrust + F_aero) / mass)
torqueBody = thrustTorque + aeroMoment
```

`integrateFree`:

```
translation: kick-drift-kick (velocity Verlet)
  v_half = v + 0.5*DT*(g_start + a_nonGrav)
  r_new  = r + DT*v_half
  g_new  = gravityAcceleration(r_new)
  v_new  = v_half + 0.5*DT*(g_new + a_nonGrav)
rotation: classical RK4 on y = (q, w), torque frozen
  I w' = tau - w x (I w)
  q'   = 0.5 * q * (0, w)
  renormalize q every tick, then validateBody
```

`runHeadless` (`runner-node.js`):

```
read data/vehicles/f9-vehicles.json
read data/parts/f9b5-structures.json
buildVehicle(data, vehicleId) -> { assembly, info }
load data/sites.json -> site.frame
r, v = siteToEci / siteToEciVelocity (COM offset = [0,0,altitude])
createSimState -> createBody -> addBody
createSimulation({ aero: createAeroBinding() }) -> setPadHold unless --free
stepSimulation x ticks -> hashState
```

`runAscentHeadless` (`runner-node.js` + `sim/ascent.js`), selected with `--ascent`:

```
buildVehicle(data, 'f9b5') -> fresh rig
createFlightSession with padHold (root anchor) and the G9 pitch programme
each guidance tick: attitude.set + per-stage engine.throttle commands on the bus
MECO when every engine on the lit stage is commanded off and none is starting/running
stop coastTicksAfterMeco after MECO -> summary { tick, altitudeM, speedMps, stagingTick, mecoTick, hash }
replay: rebuild a fresh vehicle, replay the exported command log via replayCommandBus,
        step exactly untilTick -> identical hash and recorder rows

--separations (S13): runSeparatedAscent instead
  boost phase: the lift-off burn lights; Falcon Heavy drops sl-b/sr-b at sideBoosterSeparationTick
  staging gate: current burn shuts down, every dropBefore stage is detached via stage.separate,
                the next burn lights on the continuation body
  fairing: fairing.split is sent after the active body has moved to the upper stack
  each separation: equal-and-opposite impulse (default 0), mass/momentum/angular-momentum check,
                   anomaly event if the check fails; selfchecks.js validates live state per tick
```

---

## 7. Data flow and trust boundaries

```
data/*.json ──► stack-builder ──► Assembly tree ──► massprops / engines / aero surfaces
                                        │
                                        ▼
                                    Body (sim/state)
                                        │
                    atmosphere + wind + gravity + site frames
                                        │
                                        ▼
                              core.js tick pipeline
                                        │
                                        ▼
                         state + hashState (deterministic)
```

- Vehicle data is **input**, not physics: the builder validates and wires parts, and the sim
  reads capabilities from the resulting assembly.
- Part catalogs embed provenance (`literature`, `published`, `estimate`, `legacy`, `unknown`) and
  confidence. Coefficient evidence gaps are flagged, not silently interpolated.
- `data/` and `src/` are trusted repository content. The Google Drive bridge is untrusted input:
  verify every Gemini claim against this repository before changing code.
- The mirror intentionally excludes secrets, `.git`, `node_modules`, build output and lockfiles.

---

## 8. Current implementation state

Done and verified:

| Step | Scope |
| --- | --- |
| S01 | Repo skeleton, constants policy, tooling. |
| S02 | Math library (vec3, mat3, quat, geometry, integrators, interp, PRNG, stats). |
| S03 | WGS84 frames and Earth model. |
| S04 | US76 atmosphere, wind, ephemeris, sites. |
| S05 | Parts schema, provenance, registry, materials, propellants. |
| S06 | Structures, tanks, 3-layer mass model. |
| S07 | Engines, actuators, layouts, RCS reference model. |
| S08 | Assembly, mass properties and per-tank bipropellant feed. |
| S09 | Aero surfaces, vehicle aerodynamics, thermal. |
| S10 | Vehicle data and stack builder: F9B5, FH, legacy. |
| S11 | Rigid-body state, force assembly, KDK + RK4 integration, pad hold, headless runner. |
| S12 | Command bus, events, recorder and the flight-session wiring (engine state machines, gimbal actuators, feed delivery/starvation, clamp release). |
| S12 exit (G9–G11) | Open-loop scripted ascent to the 60 km / 2 km/s staging gate with deterministic command-log replay (`--ascent`); geodetic vertical speed, `liftoff`/`startup_complete`/`start_aborted`/`meco` events; 4-fold symmetric leg aerodynamics and `padHold` `qRel` sync. |
| S13 | Multi-body separation: `stage.separate` (subtree detach into a new body, active-body hand-off) and `fairing.split` (each half its own body); inherited rigid-body velocity field and COM recomputation; equal-and-opposite impulse at one point (pusher data hooks) so mass, linear and angular momentum are conserved; FH side-booster and core drop; per-separation conservation records and live self-checks (finite state, unit quaternion, positive mass, non-negative tanks). |
| S13 post-review (G12–G14) | Shrouded surfaces stay latent until their shroud leaves (payload adapter and payload inside the fairing, stage-2 skirt inside the interstage); each engine steps with the ambient pressure of the body that currently owns it and a re-lit stage records a new `meco`; the FH boost-phase throttle comes from `burns[].consumeFraction` (0.55, clamped by the engine to its published `throttle.min`), side boosters drop on their propellant reserve, and a burn lit at liftoff ends on its own propellant budget instead of the boost-phase staging gate. |
| S14 | Landing hardware: `src/sim/hardware.js` (leg deploy actuators, per-fin grid fins, 3D RCS wrench), `src/sim/contact.js` (querySurface, contact points, mass-scaled spring-damper contact, ContactTracker), wired into `core.js` (`config.rcs`/`config.contact`), `events.js` (S14 event types) and `session.js` (bus commands + actuator/contact hooks). |
| S15 | Snapshot/replay backend: `snapshot.js` (create/serialize/deserialize/restore, hash-verified), `cheat.js` (auditable fuel/teleport/orbit/attitude cheats), `fastforward.js` (sync + yielding deterministic fast-forward with event/predicate stops) and `scenarios.js` (7 ready-made flight phases). Existing modules gained narrow JSON-safe `exportState`/`importState` seams (`events`, `contact`, `hardware`, `bus`, `recorder`, `session`, `feed`). 5 acceptance tests in `tests/sim/s15.test.mjs`, including a mid-flight quickload that continues bit-identically. |
| S16 | Three.js render core (`src/render/*`): double-precision floating origin, quality presets, data-driven procedural rocket meshes with staged multi-body spawning, pressure-aware plumes and RCS puffs, WGS84 Earth + GLSL atmosphere + seeded stars + ephemeris Sun/Moon + local ground patch, engineering overlays, and a master engine. Three.js is injected, never imported, so 6 acceptance tests run headless against a stub. `web/s16-preview.html` is an interactive verification page. S15 carryovers applied: scenario aero binding and free root-anchor teleport. L8/G19–G21 fixes: Earth placed through the floating origin, plume/nozzle axes, staging plume reattachment, radial grid fins, gimbal axes and live quality propagation. |
| S17 | Cameras and planet view: `orbit-math.js` (pure Float64 osculating two-body Kepler solver, ellipse/hyperbola sampling, radial guard, Ap/Pe and atmosphere/ground intersections), `cameras.js` (nine modes with local/planet zoom envelopes and pointer/wheel controls) and `planet-view.js` (local/planet visibility, per-body orbit lines, focus markers, bounded ECI trails, fast-forward `recordSample`, distance-scaled velocity arrow). `scene.js` wires both while keeping the S16 API. 5 acceptance tests in `tests/render/s17.test.mjs` against the shared zero-dep `tests/render/three-stub.mjs`; S16 stays 6/6. |
| S18 | Full mission-control UI: `panel-registry.js` (typed `UiError`, validated panel specs), `layouts.js` (dock/float/collapse/visibility/reorder, five workspace presets, phone mode + sheet, versioned JSON, storage), `controller.js` (bus-routed command deck, fueling, environment, time/fast-forward, quicksave/quickload, camera/quality, audited cheats, scenario switching), six panels, dark `theme.css`, responsive `dom-shell.js` and `web/sim-full.html`. Manual commands are `source: 'manual'`; cheats only via `src/sim/cheat.js`. 11 headless tests in `tests/ui/s18.test.mjs`. S17 carryovers: droneship ground sites and `velocityArrow.setLength`. |
| S19 | Telemetry & analysis suite: `telemetry-store.js` (12 recorder channels with active-body resolution and finite guards, body cards/watcher, timeline filters), `graph-math.js` (window/downsample/bounds/viewport), `glossary-data.js` (16 terms), five panels (telemetry, graphs, bodies, timeline, glossary), controller telemetry/export surface, body-watcher auto-open and recorder CSV/JSON exports. 6 headless tests in `tests/ui/s19.test.mjs` (including the G22 DOM mount regression); S18 stays 11/11. |
| S20 | Fleet pages: `src/ui/fleet/part-editor.js` (schema-driven fields, validation, live mass/COM preview, shared `FleetError`), `stack-editor.js` (stack tree, immutable mutations, payload injection, live mass/TWR/Δv evaluation), `mission-store.js` (custom parts/vehicles/payloads/missions, JSON export/import, versioned `f9soa.launch.v1` handoff and `createControllerFromHandoff`), `fleet-shell.js` (four-slide DOM shell: Parts Editor, Stack Builder, Payloads, Missions + "Fly This"), `fleet.css`, `web/fleet.html` and the `sim-full.html?launch=1` entry point. 9 headless tests in `tests/ui/s20.test.mjs`; S18 stays 11/11 and S19 6/6. |
| S21 | Base scenery & SpaceX-minimal page: `src/render/scenery.js` (data-driven launch pads with strongback/masts/tank farm/showoff, landing zones with painted target rings, heading-aligned droneships, floating-origin placement and altitude culling) wired into `scene.js`; `src/ui/minimal-shell.js` + `src/ui/minimal.css` + `web/sim-minimal.html` (full-bleed broadcast page: one-click Launch, camera/quality/scenery/HUD controls, SPEED/ALTITUDE/clock/milestone bar, `?launch=1` fleet handoff); `Minimal` links in the control room and fleet pages; S20 carryover fixes (no duplicate slide panels, string select ids, schema-safe Save Part). 5 headless tests in `tests/render/s21.test.mjs`. |
| M1-FIX-1 | Real-browser stabilization & 3D visual fix sprint (`[L18]`): `web/` mirrored into `mirror_code/`; `sim-full.html` `scenario` ReferenceError fixed; `fleet.html` Node-runner imports removed (black screen); `minimal.css` transparent overlay root + visible boot-error overlays on all three pages; `session.applyCommand` converts clamp-blocked `SeparationError`s into warning `anomaly` events; `controller.advanceFrame` pauses on unexpected errors. Six WebGL fixes: outward engine bells (`y`-ascending lathe + DoubleSide), upward-folding/deploying legs, hollow 4-bar grid-fin frames, buried-pad/ocean lowering, 220 m sun light + ±70 m shadows + daytime sky blend + brighter hemisphere fill, and clean `F A L C O N   9` hull markings. |
| S22 | 1:1 photorealistic visual overhaul + **Milestone M1 exit**: `textures.js` (procedural hull/carbon/Earth/cloud textures with headless null fallback), detail-tiered `vehicle-mesh.js` (raceways, Octaweb bulkhead, telescopic A-frame legs, perforated/serrated grid fins, parabolic Rao Merlin 1D + MVac niobium bells, fairing seams, PBR materials), Mach-diamond/vacuum `plume.js`, high-fidelity `earth-sky.js` (continent/bathymetry/city-light maps, rotating cloud deck, Rayleigh/Mie terminator shader), `quality.js` detail knobs, S21 polish (flush pedestal + clamp arms, one-click Launch unpauses) and `scene.js` detail-tier wiring. 5 tests in `tests/render/s22.test.mjs` including the M1 end-to-end handoff/quicksave/render smoke. |

Next:

| Step | Scope |
| --- | --- |
| M1 complete | **Milestone M1 (Simulator) is 100% complete and tagged `m1-complete`** — all S01–S22 steps delivered and audited. |
| M2 (next milestone) | Autonomous GNC (sensors, onboard model, EKF, ascent guidance, boostback/entry/hoverslam landing, RTLS/ASDS) — awaits user go-ahead. |

The S11 hooks (`commands`, `actuators`, `feed`, `events`, `recorder`) are now populated by
`src/sim/session.js` when a flight session is created; without a session they remain empty injection
points. `config.engineInput` still exists as the low-level throttle input (the session supplies it
from `stepEngine` state), and `sim.engineDelivery` is the feed's per-engine delivered fraction.

---

## 9. Invariants and conventions (review against these)

1. **Frame:** physics is ECI. `body.r` is COM position [m], `body.v` COM velocity [m/s].
2. **Attitude:** `body.q` is `[w,x,y,z]`, body → ECI (`v_eci = R(q) v_body`). Body axes are the
   assembly root axes, `+Z` toward the nose. `body.w` is body-axes angular rate relative to ECI.
3. **COM vs root:** `body.comRoot` is the COM in root-frame coordinates; the root origin is not
   the COM. Engine torque uses `engine position - comRoot`.
4. **Mass:** `body.mass`, full 3×3 inertia about the COM (`body.inertia`, row-major) and its
   inverse. Refresh from `assembly.massProperties()` whenever `assembly.revision` changes.
5. **Time:** `state.tick` is an integer at 80 Hz; seconds are always derived via `SECONDS(tick)`.
6. **Determinism:** no `Math.random`, no `Date`, fixed Map insertion order, `Float64Array` state,
   sorted ids in `hashState`. The same inputs must produce the same 16-hex-digit hash.
7. **Units:** SI internally; display conversions only at boundaries. Physical literals live in
   `config/constants.js` and are enforced by `check-constants`.
8. **Layering:** imports point from sim → vehicle → parts → world/frames/math/config; enforced by
   `check-boundaries`. No DOM/Three.js in `src/`.
9. **Capabilities, not ids:** engines and aero surfaces are discovered by capability; detaching a
   subtree removes its physics.
10. **Bridge:** `mirror_code/` is generated and read-only; pending `[Lx]` tickets are immutable;
    only Gemini issues `CLEAR AND OUT`.

---

## 10. Known limits at this snapshot

From `PnI/STATE.md` (S10/S11 open issues); these are documented, not hidden:

- Gravity-gradient torque and aerodynamic heating feedback on the rigid body are not modelled.
- Gimbal and propellant draw are S12; the session applies engine state machines and gimbal actuator
  limits. Thrust direction follows the S12 2-axis convention documented in `core.js`.
- The G9 ascent is an open-loop pitch/throttle programme, not a guidance law: a linear pitch ramp
  from vertical to 30° above the horizon and fixed stage throttle commands. It reaches the 60 km /
  2 km/s gate with margin but does not target an orbit; closed-loop guidance is out of scope.
- `createVehicleFeed` wires the S10 tank holders to S08b: feed ticks invalidate the assembly and
  refresh `holder.state`/`holder.masses`. A caller that does not use it keeps constant vehicle mass.
- Pad hold is a kinematic test/pre-launch constraint, not the S14 contact model; it ignores forces
  while active. `anchor: 'root'` pins the aft root plane (S12 launch clamps) and refreshes mass/COM
  during a hold-down burn; the default `'com'` keeps all S11 tests unchanged. G11 keeps the
  constraint's `qRel` in sync when `attitude.set` or `pitchBody` re-orients a held body.
- Above 86 km the atmosphere is the S04 isothermal extrapolation, not US76.
- S10 vehicle assumptions remain: engine envelopes/datum, leg hinge, grid-fin mass/area/solidity,
  RCS pack mass/placement, tank dome data, 3.8 m side-booster spacing, 55% FH core propellant
  consumption in the initial burn, 15 t reference payload; the FH throttle profile is not modelled.
- S10 divides stage propellant by catalog mixture ratio; `createVehicleFeed` registers engines whose
  record leaves O/F unknown with `mixtureRatio: { source: 'propellant-reference' }`, keeping the
  split consistent and routing each stage's fuel/oxidizer tanks to that stage's liquid engines.
- Merlin Vacuum dry mass uses a legacy TWR value (`acceptLegacy: true`); published dry-mass
  targets are unavailable. Sanity tolerances are deliberately broad.
- Rotation is RK4 on `(q,w)` with torque frozen per tick; translation is KDK. No actuator
  sub-stepping at 80 Hz was needed. Re-measure if `SIM_HZ` changes or stiffer contact/actuator
  models are added.
- S15 scenarios are whole-vehicle rigs placed at the requested flight condition, not physically
  detached stage subtrees: `apogee`, `entry-interface` and `landing-approach` keep the complete
  F9B5 assembly (mass, aero, feed, legs, fins, RCS) instead of a booster-only body. They are
  deterministic starting points, not a substitute for the S13 separation path.
- S16/S17 render limits: Earth uses a procedural offline texture (or a flat navy material in
  headless Node) rather than shipped imagery; the atmosphere is a stylistic Fresnel shader, not a
  radiative-transfer model; plumes and RCS puffs are art-directed, not particle/CFD simulations. S17
  adds the nine camera modes and the local/planet view, but the camera targets the structural root
  (not the COM), `ground-tracking` picks the nearest launch/landing/droneship site rather than a
  surveyed tracker, and orbit lines are osculating two-body conics (J2 and drag drift are not
  integrated into the drawn curve). `web/s16-preview.html` (now carrying the S17 camera/view controls)
  is a verification page served by `npm run serve`. Since `[M1-FIX-1]`, `web/` is mirrored too
  (`web__*.txt`), so Gemini can audit every page; the bridge mirrors `src/`, `data/`, `tests/`,
  `tools/`, `web/`, `package.json`, `README.md` and `PnI/*.md`. The render layer never writes
  `sim.state`; the boundary checker verifies import direction, not read-only behaviour.
- S18 UI limits: the command deck is a control surface, not an autopilot — no guidance loop, ascent
  programme or burn planner lives in `src/ui/`. The layout is a local UI state model (no drag
  resizing/reflow animation beyond dock/float/collapse), panels refresh at ~10 Hz and read only
  through `controller.getUiState()` / `getTanksSummary()`. Phone mode is a tab-bar + single sheet,
  not a full touch gesture language. `dom-shell.js` is the only DOM boundary; the core
  (`panel-registry`, `layouts`, `controller`) stays Node-testable. `web/sim-full.html` loads all
  JSON through `fetch()`, never `node:fs`, and carries a visible boot-error overlay (M1-FIX-1).
- S19 analysis limits: telemetry is sampled on the recorder grid (default 10 Hz), so the HUD shows
  the newest sampled row between ticks; body cards and graphs read the same recorder/bodies, never a
  separate store. Per-body propellant is attributed by stage domain from the single vehicle feed, so
  simultaneous bodies sharing one domain split that pool conceptually rather than modelling separate
  plumbing. `accelG` is an inertial velocity-difference estimate (no force accumulator is exposed),
  graphs normalise each channel independently, and the glossary/timeline are UI read models. Export
  is recorder CSV/JSON only; no binary or cloud telemetry sink exists.
- G12–G14 at this snapshot: a promoted `shroudedAeroSurface` is the same primitive geometry that was
  built while the part was enclosed (no claim is made about how the real skirt/adapter is loaded at
  angle of attack); engine throttle is commanded from `burns[].consumeFraction` but the engine model
  clamps it to the published `throttle.min` (Merlin 1D 0.6008, Merlin Vacuum 0.638), so the FH core
  runs at 0.6008 rather than 0.55; the cutoff reserve (`burnReserveFraction` 0.02) is a simulation
  reserve, not a published number; and separations still use a zero pusher impulse, so dropped
  boosters and fairing halves leave with the velocity field they already had — lateral clearance and
  booster re-contact are not modelled.
- S20 fleet limits: the fleet catalogue is a **local** browser store (`localStorage` in
  `web/fleet.html`, `null` in tests) — there is no server, no multi-user fleet and no cloud sync; the
  JSON export/import is a plain file round-trip. Custom parts are cloned from shipped structure
  definitions and validated against the existing schema, but the fleet editor does not yet author new
  *parameter kinds* (only new instances of existing ones). The stack builder edits the vehicle stack
  tree (add/remove/move items, clone vehicles, inject payloads) and evaluates the result through
  `src/vehicle/stack-builder.js`; it does not re-author the physical part data itself. "Fly This"
  hands the mission + resolved vehicle data to `sim-full.html?launch=1` through the `f9soa.launch.v1`
  storage key: it does not start a mission in place, and the receiving page rebuilds the scenario
  rather than restoring a live flight session. `web/fleet.html` fetches its JSON directly (the
  `runner-node.js` imports were removed in M1-FIX-1) and is mirrored to the bridge with the rest of
  `web/`.
- S21 scenery & minimal-page limits: scenery is art-directed, data-driven geometry, not a surveyed
  site model — apron/strongback/mast dimensions are representative, and droneships use the 91×52 m
  deck defaults because `data/sites.json` carries no per-ship deck dimensions yet. `showoffVehicles`
  draws a lightweight static Falcon silhouette, not a built physics-capable vehicle. Heading alignment
  uses `THREE.Matrix4.makeBasis` in a real browser and a pure Up-alignment quaternion when `Matrix4`
  is unavailable (the headless stub), so tests prove placement/heading data and the Up basis, not the
  exact in-browser heading quaternion. Scenery is culled above 150 km; cloud/debris layers and distant
  terrain are out of scope. The minimal shell reads telemetry at the recorder grid (~10 Hz) and
  formats it for the bar; milestone pills are event-log lights, not a mission-phase model.
  `web/sim-minimal.html` is a verification page and, like the other `web/` pages, is not mirrored.
- S22 visual-overhaul limits: the "1:1" claim is about **structural anatomy and silhouette** (raceways,
  Octaweb, telescopic A-frame legs, waffle/serrated grid fins, Rao bells, turbopump ducts, MVac
  niobium extension, fairing seams) and about the detail tiers scaling geometry — not a photogrammetry
  match of the real vehicle. Textures are procedural (canvas-drawn, seeded) rather than scanned PBR
  assets: the Earth uses simplified continent polygons + noise, not satellite imagery, and city lights
  are stylised coastal clusters. In headless Node every texture factory returns `null` (no DOM), so
  tests prove geometry/material wiring and the shader source, not pixel output; a real browser remains
  the visual authority. `detailLevel` changes rebuild vehicle rigs on the next `sync`, which can cost a
  frame on low-end phones; `low` keeps the exact silhouette with lightweight geometry. Mach diamonds
  and the terminator glow are art-directed shader/material effects, not CFD or radiative transfer.

---

## 11. Suggested review focus for Gemini

1. **Force/torque assembly correctness** (`src/sim/core.js`): sign conventions, engine lever arm
   vs COM, ambient-pressure thrust, 2-axis gimbal rotation and its torque sign, feed
   `deliveredFraction` scaling, aero force applied about the COM, gravity at the COM.
2. **Rotation math** (`attitudeDerivative`, `integrateFree`, `math/quat.js`): `q' = 0.5 q⊗(0,ω)`
   convention, `I w' = τ − ω×(Iω)`, quaternion normalisation and drift.
3. **Mass-property cache invalidation** (`state.js`, `core.js`, `vehicle/massprops.js`): stale
   mass/inertia after assembly mutation, singular inertia, symmetry.
4. **Aero binding** (`sim/aero-binding.js`): air-relative velocity sign and frame, moment reference
   (`comRoot`), zero-flow behaviour, evidence flags forwarded not swallowed.
5. **Pad hold** (`applyPadHold`): exact zero ground-relative motion, Earth-rate body rate, attitude
   composition order, COM vs root anchoring, mass refresh during a hold-down burn, no force leakage.
6. **Determinism**: iteration order, hash coverage (tick, theta0, id, r, v, q, w, mass, COM, inertia), no hidden
   state, stable floating-point paths.
7. **Architecture boundaries** (`tools/check-boundaries.mjs`, `tools/check-constants.mjs`): whether
   the enforced rules actually match the intended layering, and whether S12/S13 hooks can be added
   without breaking them.
8. **Security and trust**: no secrets in the mirror or tickets; vehicle/part data validated before
   use; bridge content treated as untrusted; no evaluation of bridge-provided code.
9. **Test adequacy**: whether S11 tests would catch a sign flip, a frame swap, a stale cache or a
   non-deterministic path — not merely whether they pass.
10. **Deferred integration risks** documented in §10: S10 propellant ownership vs S08b feed, and
    the temporary `engineInput` interface that S12 replaces.
11. **Plan/state conformance** (`PnI/PROJECT-F9_3D_PLAN.md`, `PnI/STATE.md`,
    `PnI/IMPLEMENTATION_STEPS.md`): whether the code, this map and the ticket agree with the locked
    decisions, step scope, open issues and verification claims in the original planning documents.
12. **Post-review physics** (`sim/separation.js`, `vehicle/stack-builder.js`, `sim/session.js`,
    `sim/ascent.js`): whether promoting `shroudedAeroSurface` on a detached root and on the fairing
    host plus its children is the right set of parts, whether the per-body pressure lookup can miss a
    part (an engine in no assembly falls back to the active body), and whether a propellant-reserve
    cutoff is the right physical statement for a burn that was lit at liftoff.
13. **S16 render core** (`src/render/*`): the ECI → Three.js basis and `[w,x,y,z]` → `(x,y,z,w)`
    quaternion conversion, root-vs-COM placement, floating-origin precision, rebuild-on-separation
    vs no-rebuild-on-fuel-burn, whether any module accidentally writes `sim.state`, and whether the
    injected-`THREE` rule is truly upheld by `check-boundaries`.
14. **S17 cameras and planet view** (`src/render/{orbit-math,cameras,planet-view}.js`): Kepler
    element signs (`e` vector, perifocal `P/Q/W` basis, true anomaly), sphere-intersection branches,
    the degenerate radial guard, all nine camera anchors and the two zoom envelopes, focus-vs-booster
    resolution, onboarding frame composition, trail sampling thresholds, and that the planet view
    remains a pure sample of `sim.state` (no physics writes).
15. **S18 mission-control UI** (`src/ui/*`): that every manual flight action truly goes through
    `session.bus` with `source: 'manual'` (no direct `body.r`/`body.q`/engine/tank writes), that
    cheats only reach `src/sim/cheat.js` and log `cheat` events, that `getUiState`/`getTanksSummary`
    are read-only, that the headless core has no DOM dependency while `dom-shell.js` has no physics,
    that layout JSON is version-checked, and that `loadScenario` fully resets runtime state
    (paused, time scale, wind/ISA, `cheated`).
16. **S19 telemetry & analysis** (`src/ui/{telemetry-store,graph-math,glossary-data}.js` and the five
    panels): that every channel and export still reads `session.recorder` (no duplicate store), that
    all getters are finite-guarded on pad/radial/hyperbolic states, that channel registration is
    idempotent and re-runs on a fresh `loadScenario` recorder, that graph downsampling keeps first and
    last samples and bounds never divide by zero, that body cards/watcher auto-open on separation, and
    that CSV/JSON headers and latest-row values match `getTelemetryChannels`/`getTelemetryLatest`.
17. **S20 fleet pages** (`src/ui/fleet/*`): that the fleet store never mutates the shipped
    `data/vehicles`/`data/parts` defaults (every write is a clone), that `mutateStack` and
    `injectPayloadIntoVehicle` are immutable and cannot corrupt the source vehicle, that the launch
    handoff is version-checked and is the only path from "Fly This" into the simulator, that the
    handoff payload is the same data the sim rebuilds from (no second source of truth), that the
    shared `FleetError` is the single error type across the fleet layer, and that `fleet-shell.js` is
    the only DOM boundary in the fleet layer.
18. **S21 scenery & minimal page** (`src/render/scenery.js`, `src/ui/minimal-shell.js`): that the
    site ENU basis + heading rotation is right-handed and flush with the WGS84 surface, that site
    placement goes through the floating origin (no Float32 jitter), that altitude culling cannot
    leave a stale visible group, that `setOptions` visibility is applied without rebuilding geometry,
    that scenery never writes `sim.state`, that every minimal-shell flight action routes through
    `controller` as a manual bus command (never a direct body/engine write), and that the `?launch=1`
    handoff path on `sim-minimal.html` uses the same controller/scenario rebuild as `sim-full.html`.
19. **S22 visual overhaul** (`src/render/textures.js`, `vehicle-mesh.js`, `plume.js`, `earth-sky.js`,
    `quality.js`): that the detail tiers preserve the S16 invariants (engine/grid-fin/leg counts, bell
    `z < 0`, fin `mesh.position.x > 0`, plume cones attached to the gimbal pivot), that MVac is
    detected from `exitAreaM2`/exit radius and never from a vehicle id, that texture factories degrade
    to null without a DOM and dispose cleanly with a DOM, that `detailLevel` rebuilds happen only on
    the next `sync` (read paths such as `getRig` stay valid), that the plume colour/diamond math is
    driven by `pressure / AIR.seaLevelPressure` (no `Math.random`), and that the atmosphere shader is
    view-dependent and still toggles through `setQuality`.
