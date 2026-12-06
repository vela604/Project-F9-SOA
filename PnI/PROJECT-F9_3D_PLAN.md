# PROJECT-F9_3D — Master Plan

> Living document. Edit freely, but every change to a **locked decision** (§3) must get a new
> Decision-Log entry (§14) and a line in `STATE.md`. Section numbers are stable on purpose:
> `PnI/tools/bundle.mjs` can extract single sections (e.g. `doc: PROJECT-F9_3D_PLAN.md#5,6`).

---

## 1. Vision & goals

A from-scratch, **3D (6-DOF), high-realism rocket simulator** inspired by SpaceX vehicles, built so
that a **GNC system** (guidance, navigation, control) and a **mission planner / tuner** (Atlas-Prism)
can later be developed on top of it.

**Targets, in order (each fully finished before the next starts):**

| # | Milestone | Content |
|---|-----------|---------|
| M1 | **Simulator** | Falcon 9 Block 5 + Falcon Heavy flying under **manual control**, full-control UI, world, fleet pages |
| M2 | **GNC** | Guidance for F9 and FH (ascent, staging, boostback/entry/landing, orbit insertion), sensors + estimator |
| M3 | **Atlas-Prism** | Planner / tuner engines for F9 and FH missions |
| M4 | **Starship** | Super Heavy + Ship, tower catch, ship reentry (flaps, heat shield), then its GNC + planner engines |
| M5 | **Dragon crew** | Dragon + docking with ISS, then its GNC |

**Non-goals right now:** guidance, planner, sensors/noise (only *hooks* are built in M1), multiplayer,
audio, accounts/backend.

**Design promise:** adding a new vehicle, engine, material, aero surface or ground asset is **data
(plus at most one new small module)**. It must never need edits across the codebase.

---

## 2. Principles (apply to every line of code)

1. **No hardcoded values.** Every constant lives in exactly one place (§4.1). Changing `SIM_HZ`
   from 80 to 100 is a one-line change and nothing else.
2. **Data-driven behaviour.** Code never branches on a part's `id`/`role` *string*. Code asks a part
   for **capabilities** (`thruster`, `tank`, `aeroSurface`, `actuator`, `separable`, ...).
3. **Derive, never store.** Mass, COM, inertia, drag are *computed from the vehicle tree*. Removing a
   part removes its mass automatically (the old "fairing mass after split" bug cannot exist).
4. **Truth ≠ knowledge.** The simulator owns truth. Everything GNC sees later passes through a
   sensor layer. M1 only builds the boundary, not the sensors.
5. **Core is headless.** `src/core` has no DOM, no `window`, no Three.js. Rendering only *reads*
   state. Same core runs in browser, Web Worker, and Node (Termux).
6. **Deterministic.** Fixed timestep in integer ticks; seeded PRNG only; no `Math.random`/`Date.now`
   in core. Same inputs ⇒ bit-identical outputs.
7. **One command bus.** Manual UI, scripts, cheat tools and (later) guidance all send the same typed
   commands. Guidance gets no private wiring.
8. **Library first.** Anything used twice becomes a helper in a library module. No copy-pasted logic.
9. **Honest realism ladder.** Model what GNC really feels first (§12); add exotic effects as
   plug-ins later.
10. **Design for Starship now** (§13) even though it is built last.

---

## 3. Locked decisions (summary — full log in §14)

| ID | Decision |
|----|----------|
| D01 | New repo, written from scratch. Old 2D repo = **reference for requirements and real-world numbers only**, never a structural template |
| D02 | JavaScript **ES modules + JSDoc types**; served by a tiny local server (Termux/Acode OK); Node for headless |
| D03 | Rendering: **Three.js** |
| D04 | **SIM_HZ = 80**, guidance Hz = 80 by default; both derived from `config/constants.js` |
| D05 | Physics integrates in **ECI**; one `frames` module converts ECI↔ECEF↔geodetic↔local ENU |
| D06 | Atmosphere: **US Standard Atmosphere 1976** + wind model |
| D07 | Aerodynamics: **surface primitives** (parts own their surfaces; vehicle sums them) |
| D08 | Tuning/calibration lattice style of Atlas-Prism (integer lattice, bit-identical) is kept for M3 |
| D09 | Two run modes eventually: **ideal/deterministic** and **noisy/real-hardware**. M1 = ideal only, but interfaces exist |
| D10 | First UI = **full-control page**; minimal telemetry page after; dark mission-control look; minimal SpaceX-style public page |
| D11 | Build order: F9B5 → FH (sim) → GNC → Atlas-Prism → Starship → Dragon |
| D12 | Phone-first workflow: all tooling runs on Termux/Node builtins only; UI must work on a phone |
| D13 | World: SpaceX-inspired real-location base (see §8), 3 launch sites, 2–3 landing zones, ocean |

---

## 4. Architecture

### 4.1 Folder & repo layout

```
<parent>/Project-F9-SOA/  ← git repo root:
  PnI/                     planning files and tools/bundle.mjs
  _bundle/                 generated upload bundles (git-ignored)
package.json           (type: module; scripts: serve, test, check)
tools/                 check-constants.mjs  check-boundaries.mjs  serve.mjs
src/
  config/     constants.js  units.js  features.js
  math/       vec3 quat mat3 integrators interp (1D/2D tables) prng stats
  frames/     frames.js          ECI/ECEF/geodetic/ENU + site frames
  world/      earth.js gravity.js atmosphere-us76.js wind.js ephemeris.js ocean.js sites.js
  parts/      registry.js schema.js materials.js propellants.js
              structures.js tanks.js engines.js actuators.js aero-surfaces.js
              attachments.js thermal.js ground-assets.js
  vehicle/    assembly.js massprops.js feed.js aero.js propulsion.js separation.js stack-builder.js
  sim/        state.js core.js bus.js events.js recorder.js snapshot.js
              fastforward.js cheat.js selfchecks.js scenarios.js runner-node.js
  sensors/    (M2)    gnc/ (M2)    prism/ (M3)
  data/       parts/*.json  vehicles/*.json  sites.json  missions/*.json
  render/     scene.js floating-origin.js vehicle-mesh.js earth-view.js sky.js
              cameras/*.js  planet-view.js  fx/*.js
  ui/         panels/  (registry)  charts/  layouts/  pages/
              fleet.html  sim-full.html  sim-minimal.html
tests/        node-run tests, one folder per src module
```

**Dependency direction (enforced by `tools/check-boundaries.mjs`):**
`math → frames → world → parts → vehicle → sim → (sensors → gnc → prism)`; `render` and `ui` may
import `sim` read-only; **nothing in `src/` core imports `render` or `ui`**; `gnc` may import only
`sensors` outputs, `bus` and `math` — never `sim/state` truth.

### 4.2 Single source of truth for values

`src/config/constants.js` exports, and *only* it defines:

- Time: `SIM_HZ`, `DT = 1/SIM_HZ`, `GUIDANCE_HZ`, `GUIDANCE_EVERY_N_TICKS`, `TICKS(sec)` helper.
- Physical: `G0`, `EARTH` (WGS84 a, f, ω, GM, J2), `SOLAR` constants, `R_GAS`, `AIR` constants.
- Defaults: numerical tolerances, recorder rates, UI refresh rates, trail lengths, etc.
- Everything is derived (`DT`, `GUIDANCE_EVERY_N_TICKS`) from the primaries.

Rules: no numeric literal with physical meaning anywhere else. `tools/check-constants.mjs` scans
for suspicious literals (9.80665, 6371000, 3.986e14, 80, 1/80 ...) and fails the test run.
Time inside core is an **integer tick counter**; seconds are derived (`t = tick * DT`).

### 4.3 Parts, capabilities, vehicle tree

A **part type** is JSON-like data + optional small module, validated by `schema.js`:

```
{ id, name, kind,
  params:      schema of user-editable numbers (unit, min, max),
  geometry:    primitive(s) (cylinder, cone, ogive, dome, box, lattice) for render + mass,
  mass:        { model: 'physical' | 'measured', ... }            // see §5
  attach:      named attach points (position, orientation, allowed child kinds),
  capabilities:{ tank?, thruster?, aeroSurface?, actuator?, separable?, thermal?, ground? ... } }
```

A **vehicle** is a **tree** of part instances (not a list). Parent→child via attach points.
Falcon Heavy = one core booster with two side-booster subtrees on radial attach points. A stack,
a payload, a fairing, legs, grid fins, a Starship flap — all just nodes.

`assembly.js` builds the tree; `massprops.js` derives total mass/COM/inertia (parallel-axis) with
dirty-flag caching (only dynamic nodes re-evaluated per tick: propellant, deployables).
**Separation** = detach a subtree → becomes a new rigid **Body** with inherited velocity; momentum is
conserved by construction; mass leaves with the subtree.

Bodies are tracked by **stable id in a Map**; array indices are never used as identity.

### 4.4 Propellant & feed system (not a global pool)

- A **propellant** type has fuel + oxidizer (+ optional pressurant): densities, O/F ratio,
  vapour properties. RP-1/LOX, CH4/LOX are data.
- Every **tank** holds its own masses (fuel, oxidizer, ullage) → COM and slosh derive per tank.
- `feed.js` routes tank → engine groups via data-defined connections (crossfeed possible, off by
  default). Engines draw ṁ_fuel and ṁ_ox at the propellant's O/F; starvation shuts engines.
- **Fueling control:** master load % and per-tank load % (fuel and oxidizer follow the O/F ratio
  automatically; ullage handled). Changing load changes COM/inertia/slosh with no extra code.

### 4.5 Propulsion & actuators

- Thrust: `F = ṁ·Ve_vac − Pa·Ae` (pressure-aware; sea-level and vacuum Isp come out of it).
- Engine data: Ve_vac, Ae, max ṁ, throttle min/max, throttle rate, start/shutdown transients,
  gimbal envelope (rate and accel limits), ignition count, dry mass (TWR-derived or measured).
- **Engine layouts** are data: multi-ring (center + N rings), 3D slot positions, per-slot
  capabilities (gimbal, throttle group, fixed). Octaweb, Raptor 3/10/20 rings, 3+3 ship layouts.
- Actuators (gimbal, grid fin, flap, leg, pusher, valve) share one rate/accel-limited actuator model
  with identical command interface → guidance sends angles, the model limits them physically.
- RCS: cold-gas/hot-gas thruster sets, per-thruster positions in 3D, PWM or direct force commands.
- Slosh: Abramson-style equivalent pendulum/spring per tank (from fill ratio) as an optional plug-in
  with a feature flag; it must be cheap to turn off.

### 4.6 Aerodynamics (surface primitives)

Each part contributes **aero surfaces** (cylinder body, ogive/cone nose, flare, grid fin, flap,
leg, fairing half, payload bulge...). A surface has: reference area, local frame, coefficient tables
`Cd/Cl/Cm(Mach, alpha[, deflection])`, and (optional) thermal params. `aero.js` sums forces/moments
at each surface's own centre of pressure in the body frame → total aero + COP comes from the tree,
so **adding legs/fins/flaps changes aerodynamics automatically**; removing them removes it.
Includes base/plume effects as a simple thrust-and-pressure-dependent base-drag term (plug-in).

Thermal: per-surface stagnation heating (Sutton–Graves-style), surface temperature node with
material properties (specific heat, emissivity, limits) → heat-shield/steel/titanium behaviour is
a material choice, not new code. Aero-shielding by fairing/body (surface shadowing) is a later
plug-in on the same data.

### 4.7 Rigid-body core & integration

- State per body: `r_eci, v_eci` (m, m/s), `q` (body→ECI), `ω_body`, plus subsystem states.
- Fixed step RK4 (or velocity-Verlet-style split where better) at `DT`, with actuator sub-stepping if
  stable-step analysis requires it (decided in S11 with a measured test).
- Forces: gravity (central + J2), thrust (per engine at its position), aero (§4.6), contact/ground,
  pushers/separation impulses, wind via atmosphere-relative velocity.
- Order of operations per tick is **fixed and documented** in `core.js` header (commands → actuators
  → feed → forces → integrate → events → recorder).

### 4.8 Command bus, events, recording

- **Commands**: typed, tick-stamped, source-tagged (`manual|script|cheat|guidance`). Examples:
  `engine.throttle`, `engine.gimbal`, `engine.ignite/shutdown`, `stage.separate`, `fairing.split`,
  `legs.deploy`, `gridfin.set`, `rcs.set`, `fuel.load`, `time.scale`.
- **Events**: ignition, MECO, separation, max-Q, apogee, entry interface, touchdown, anomalies...
  every event timestamped by tick and logged.
- **Recorder**: telemetry **channel registry** (id, unit, getter, rate). Graphs, exports and (later)
  Atlas-Prism metrics all read channels — nothing hand-wires fields.
- Commands + seed + initial state ⇒ **deterministic replay**.

### 4.9 Debug & productivity tools (in core, not afterthoughts)

- **Cheat**: set any state (position, velocity, attitude, rates, fuel, tick, engine/actuator state,
  separate/attach). A cheated run is **flagged** (`run.cheated = true`, event-logged) and can never be
  silently scored by the tuner.
- **Quicksave / quickload**: full serialisable snapshot at any tick.
- **Scenario starts**: pad, in-flight preset, apogee, entry interface, orbit, landing approach.
- **Time controls**: pause, single-step, 0.1×–100×.
- **Fast-forward**: same core, no rendering, in a Worker; "to T+X" or "+X s"; stops optionally at
  events. **Planet view stays live during fast-forward** (cheap: trail + marker + osculating orbit).
- **Self-checks** every run: mass conservation, quaternion norm, energy drift, NaN guard, tank ≥ 0.
- **Failure-injection hooks** (engine out, actuator stuck/lag): hooks only in M1, used in M2+.

### 4.10 Sensors / navigation / guidance boundary (built in M2, reserved now)

`Truth → Sensors(noise, bias, rate, latency) → Navigation(estimator) → Guidance → Commands → Truth`.
GNC code may import only the sensor-output type, the command bus and math. **Onboard model is
deliberately a separate copy of the physics** (`src/gnc/onboard-model`) with an adjustable
`modelError` (mass, Cd, wind...). `modelError = 0` ⇒ ideal mode; `> 0` ⇒ real-world mode.
Mass in guidance comes from **dead-reckoning** (initial mass − integrated burn), not from truth.

Planned library, `src/gnc/` (M2): `onboard-model.js` (propagator with feature mask, e.g.
`predict(state, ticks, {ignore:['rcs','gridFins']})`), `ekf.js`, `predict-to-event` (apogee,
altitude crossing, MECO), `predict-impact` (point + covariance), Jacobians (finite diff),
propellant-to-go, suicide-burn solver, Monte-Carlo dispersion runner, guidance block library.

---

## 5. Mass modelling (replaces the old single "shell factor")

Three layers per part; every part reports which layer produced each number:

1. **Physical layer** — wall thickness from `t = p·r / σ_allow × SF` (plus domes, baffles, skirts,
   stringers as simple multipliers with sources), material density/strength from `materials.js`.
2. **Named subsystem masses** — engines (TWR), legs, fins/flaps, plumbing, avionics, harness, heat
   shield tiles, separation hardware. Each named, each overridable with `massOverrideKg` for
   "published real value".
3. **Calibration residual** — whatever physics doesn't explain (insulation, brackets, wiring) is a
   **named correction per part type** with `{reference, expectedKg, residualKg, errorPct}`.
   `tests/mass-report` prints physical vs published for every shipped vehicle. The user's old
   calibration idea survives, but visibly and per part type, not as one global fudge.

---

## 6. Earth & environment

- **Shape/gravity:** WGS84 ellipsoid, rotation ω_E, central gravity + J2 (higher harmonics later).
- **Frames:** `frames.js` — `eciToEcef(r, t)`, `ecefToEci`, `ecefToGeodetic`, `geodeticToEcef`,
  `enuBasis(lat, lon)`, `siteFrame(site)`, plus velocity transforms with the ω×r term.
  Render/sites/ground work in ECEF or site-ENU; physics in ECI; one call converts.
- **Atmosphere:** US76 (table-based layers; above its limit a documented extrapolation), density,
  pressure, temperature, speed of sound, viscosity. Optional day/temperature offset knob.
- **Wind:** altitude profile (data) + seeded gusts/shear; modes: none / steady / profile / stochastic.
- **Sun & Moon:** low-precision analytical ephemeris (sufficient for lighting, eclipse, phases).
  Sun direction also feeds solar-heating/eclipse later.
- **Ocean:** flat-geoid sea level with wave field (visual + droneship motion later; heave/pitch/roll
  of droneship is a ground-asset feature).

---

## 7. Vehicles (data, not code)

**Falcon 9 Block 5:** 9× Merlin 1D (octaweb, all gimbal), stage 2 with MVac, interstage with grid
fins (×4), 4 landing legs, cold-gas RCS, fairing (two halves, carbon composite), payload adapter,
payload; optional Dragon later.
**Falcon Heavy:** core booster + 2 side boosters (each with nose cone, radial attach/separation
hardware, legs, grid fins), center-core throttle profile support, same stage 2 and fairing.
**Legacy rocket:** booster + nose cone (also used as FH side boosters).
**Reference real-world numbers (approximate — verify when coding, record sources in the data file):**
F9 height ≈ 70 m, diameter 3.7 m; liftoff mass ≈ 550 t; SL thrust ≈ 7.6 MN; FH liftoff thrust
≈ 22.8 MN, mass ≈ 1,400 t; stage-2 MVac ≈ 981 kN, Isp_vac ≈ 348 s; fairing ≈ 13 m × 5.2 m.
Typical timeline: max-Q ≈ T+70–80 s, MECO ≈ T+2:30. Used as *sanity targets*, not as hard asserts.

---

## 8. World & sites

- A **sites registry** (`data/sites.json`): id, type (`launchPad|landingZone|droneship|base|tower`),
  geodetic position, heading, geometry/asset parts, compatible vehicles.
- **Base:** inspired by real SpaceX locations (Florida / Texas / California flavour), compact:
  three launch sites (F9B5, FH, Starship), 2–3 landing zones, nearby ocean for the droneship.
  Vehicles may be shown standing on pads ("showoff"), togglable.
- **Ground assets are parts too** (tower, catch arms/Mechazilla, clamps, strongback, droneship):
  they have attach points and capabilities (`groundInterface`), so catching is a later *feature*, not
  a refactor.

---

## 9. UI & rendering

### 9.1 Pages
1. **Fleet** — slides: *Family parts editor* → *Stack builder* (tree) → *Payloads* → *Missions*
   (mission = stack + payload + site + target orbit/profile). "Fly this" opens the sim loaded.
2. **sim-full** (built first) — the control room; huge but organised (see 9.2).
3. **sim-minimal** — dark, SpaceX-style: T+, speed, altitude, stage status, clean cameras,
   resolution options.

Data = plain JSON with **export/import** (localStorage is only a cache).

### 9.2 sim-full control room
- Centre: 3D viewport (Local view). Panels around it: **panel registry** (one file = one panel;
  registry gives dock / float / collapse / hide / reorder; layouts saved and exportable).
- **Phone layout:** bottom tab bar + sheets; same panels, different container.
- **Workspace presets:** Ascent, Staging, Landing, Orbit, Debug.
- Panels (minimum): command deck (throttle, gimbal, ignite/shutdown, stage, fairing, legs, grid
  fins, RCS), **fueling** (master % + per tank), environment (wind, atmosphere offsets, slosh toggle),
  time controls + fast-forward, telemetry numbers, graphs, events timeline, **bodies** (a card per
  separated body: focus/follow/camera), cheat/debug, quicksave, camera, resolution/quality, glossary.
- **Phase-aware**: on separation the relevant body's panels open automatically.
- Cameras (rig registry): chase, pad, booster-follow, onboard, ground tracking, droneship cam,
  orbit, free, cinematic.
- **Local view** (limited zoom) and **Planet view** (any zoom): vehicle arrows, trails, and a
  **two-body osculating orbit** (Earth gravity only, no drag; ellipse or hyperbola from (r, v) via
  Kepler elements; marks atmosphere/ground intersection). Planet view stays live in fast-forward.
- Quality presets (resolution scale, shadows, FX, trails) from the start (phone GPUs).

### 9.3 Rendering
Three.js; **floating origin** (render relative to focus body); vehicle meshes **procedurally built
from the part tree** (geometry primitives), plume FX, Earth with textures/atmosphere shader, sky with
sun/moon from ephemeris, ocean.

**S18–S21 delivery (2026-12-06):** `src/ui/pages/sim-full.html` (control room, 14 panels, 5
workspaces, phone tab bar), `src/ui/pages/fleet.html` (parts editor, stack builder, payloads,
missions, data export/import) and `src/ui/pages/sim-minimal.html` (dark telemetry, clean cameras,
quality) are implemented. Base scenery is `src/render/scenery.js`: pads, towers, landing-zone discs,
droneship decks and base blocks from the sites registry, placed through the floating origin and site
ENU frame, with togglable show-off vehicles. Scenery is visual (no physics bodies); the droneship
deck is static. Phone/GPU visual verification and the user's manual F9B5/FH flights are still open.

---

## 10. Quality & verification

- `npm test` runs node tests for every `src` module (no DOM needed).
- Mandatory checks: constants-literal scan, import-boundary scan, determinism (run twice ⇒ identical
  hash), self-checks (§4.9), mass-report vs published figures.
- Per-milestone **reference runs** (stored in `tests/reference/`): numbers + tolerance + source note.
- Regression rule: a physics change that shifts a reference number needs an explicit note in `STATE.md`.

---

## 11. Phases at a glance

`Foundation (S01–S04) → Parts & vehicle (S05–S10) → Sim core (S11–S15) → Render & UI (S16–S22)`
Details, acceptance tests and per-step context lists: `IMPLEMENTATION_STEPS.md`.

---

## 12. Realism ladder

**Tier 1 (M1, must):** 6-DOF, rotating Earth, J2, US76 + wind, surface aero with Mach/alpha tables,
pressure-aware thrust, gimbal/throttle dynamics, tank-level mass/COM/inertia, staging dynamics,
ground contact, legs, grid fins, RCS, heating (basic), slosh (switchable).
**Tier 2 (later, plug-ins):** plume–aero interaction, engine transients detail, structural loads and
bending, propellant thermal behaviour, detailed ocean, contact physics for catch arms.
**Tier 3 (optional):** aeroelastic effects, higher-order gravity, full weather.

---

## 13. Starship-readiness checklist (must hold already in M1)

- [ ] Propellant: separate fuel/oxidizer (CH4/LOX) + per-tank mass + header tanks + transfer.
- [ ] Multi-ring engine layouts in 3D; engine-out ready.
- [ ] Actuator-driven aero surfaces (flaps with hinge angle) and per-surface heating.
- [ ] Materials with thermal data (stainless steel, tiles, titanium, carbon).
- [ ] No attitude/AoA assumptions (belly-flop 90° AoA must be valid).
- [ ] Ground assets as parts with attach points (tower, catch arms, clamps).
- [ ] Re-ignition counts, ullage/settling hooks.
- [ ] Parts able to represent "ship + booster" as two trees in one scenario.

---

## 14. Decision log

| ID | Date | Decision | Why | Status |
|----|------|----------|-----|--------|
| D01 | — | New repo from scratch; old repo = requirements/data reference only | Avoid inheriting hardcoded 2D structure | locked |
| D02 | — | ES modules + JSDoc, local server, Node headless | No build step, works on Termux | locked |
| D03 | — | Three.js | Mature, phone-capable WebGL | locked |
| D04 | — | 80 Hz, single constant | Control from one place | locked |
| D05 | — | ECI physics + frames module | Rotation handled naturally; ECEF available by one call | locked |
| D06 | — | US76 atmosphere | Standard reference | locked |
| D07 | — | Surface-primitive aero | New parts bring their own aero | locked |
| D09 | — | Ideal mode first; noisy mode interfaces built in | Matches workflow | locked |
| D10 | — | sim-full first, sim-minimal second | User preference | locked |
| D11 | — | Order F9→FH→GNC→Prism→Starship→Dragon | User preference | locked |
| D13 | — | SpaceX-inspired real-location base | User preference | locked |
| D-S11-1 | 2026-12-04 | Translation: kick-drift-kick (velocity Verlet); rotation: RK4 on (q, ω); no actuator sub-stepping at 80 Hz | Measured with `tools/measure-integrators.mjs`: KDK energy drift is at RK4 level (~2.6e-13 vs 9.2e-14 over two J2 orbits) at about half the cost; RK4 on (q, ω) holds torque-free energy and inertial angular momentum to ~1e-9 over 120 s | locked |

*(Append new rows; never rewrite history. Add the date when committing.)*

---

## 15. Open questions (to be resolved when their step starts)

- ~~Integrator choice & actuator sub-stepping~~ — resolved in S11 by D-S11-1.
- Exact US76 extrapolation above its table range (S04).
- FH separation: simple impulse first vs pusher dynamics (S13 default: impulse + data hooks).
- ~~Droneship motion model depth~~ — resolved for M1 in S21 as a static deck (no heave/pitch); a
  moving deck is a Tier-2 question, not an M1 blocker.
- Texture/asset sources for Earth, sky, scenery (S16/S21; the scene must keep working offline with
  flat colours, so textures remain optional).
- S22 M1 exit: the user must manually fly F9B5 and FH end-to-end and sign off. The reference suite,
  performance numbers and browser checks are delivered, but they do not replace that acceptance.
