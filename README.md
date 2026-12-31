# Project-F9-SOA (ZADS)

Deterministic 3D (6-DOF) launch vehicle flight simulator built in vanilla ES modules + Three.js, featuring a bit-for-bit Falcon 9 Block 5 & Falcon Heavy physics stack, WGS84/J2 gravity, US76 atmosphere with stochastic jet-stream wind, Mach 0–25 aerodynamics with SRP and rotational damping, Abramson propellant slosh, fairing recovery parachutes, multi-screen broadcast HUD with instant replay, and an isolated GNC guidance boundary.

## Quick Start

```bash
# Start local HTTP server (required for ES modules & JSON data fetches)
npm run serve

# Run static governance checks (constants & layer import boundaries)
npm run check

# Run full test suite (or a targeted subfolder/file)
npm test
node tests/run.mjs sim/gnc-prep
```

## Web Pages (`web/`)

| Page | Purpose |
|---|---|
| `web/index.html` | ZADS showcase landing page |
| `web/simulation.html` | **Control Room** — manual flight & engineering cockpit |
| `web/simulation-pro.html` | **Simulation Pro** — guidance-focused 1–4 screen broadcast suite with multi-angle instant replay |
| `web/zads-fleet.html` | **Vehicle Control** — vehicle stack builder, payload editor, and mission catalog |
| `web/zads-bases.html` | **Ground Control** — global launch pads, landing zones, droneships, and spectator viewpoints |
| `web/components.html` | **Components Library** — interactive 3D hardware bay & shared hardware specs |

## Repository Structure

```text
Project-F9-SOA/
├── data/                   # Shipped JSON catalogs (vehicles, structures, sites, viewpoints, textures)
├── src/
│   ├── config/             # Single-source physical constants (constants.js), units, hardware specs
│   ├── math/               # Pure Float64Array vec3, mat3, quat, RK4, geometry, PRNG
│   ├── frames/             # WGS84 ellipsoid, ECI <-> ECEF <-> Geodetic <-> Site ENU transforms
│   ├── world/              # J2 gravity, US76 atmosphere, stochastic wind, ephemeris, surface model
│   ├── parts/              # Engines, propellants, materials, tanks, structures, RCS, aero surfaces
│   ├── vehicle/            # Assembly tree, mass properties, feed system, Tier A/B aero, stack builder
│   ├── sim/                # Deterministic 80 Hz core, command bus, session, slosh, chute, snapshots, obs
│   ├── sensors/            # Ideal & deterministic noisy sensor models
│   ├── gnc/                # Isolated autonomous guidance modules (interface v1, zero core leaks)
│   ├── view/               # Worker host, snapshot transport & frame interpolation
│   ├── render/             # Three.js engine (core + atmosphere/, plume/, models/, stages/, fx/)
│   └── ui/                 # Headless mission controller, telemetry store, audio, control panels
├── web/
│   ├── *.html              # Live entry pages (root URLs preserved)
│   ├── shared/             # ZADS Z2 shared theme CSS/JS/fonts
│   ├── sim/                # Control Room modules & panels/
│   ├── sim-pro/            # Simulation Pro HUD, chrome, replay, mission & report modules
│   ├── fleet/              # Vehicle Control visuals & editors
│   ├── bases/              # Ground Control embedded 3D site view
│   ├── components/         # Components Library 3D showroom
│   └── legacy/             # Historical & preview HTML pages
├── tests/                  # Headless Node acceptance & unit test suites
├── tools/                  # Dev server, constant/boundary checkers, integrator benchmarks, archive/
└── PnI/                    # Engineering plans, protocols, and living state docs
```

## Architecture & GNC Contract

Core layers obey strict one-way imports enforced by `tools/check-boundaries.mjs`:

`math -> frames -> world -> parts -> vehicle -> sim -> sensors -> gnc -> prism`

- **GNC isolation:** Modules under `src/gnc/` may import only `src/gnc/*`, `src/sensors/*`, `src/math/*`, `src/config/*`, and `src/sim/bus.js`.
- **Observation & command boundary:** Each guidance tick receives a deep-frozen, JSON-safe observation (`imu`, `nav`, `altimeter`, `airData`, `aero`, `target`, `vehicle`, `propulsion`, `contact`, `commandAcks`) and returns validated command-bus messages (`source: 'guidance'`).
- **Controller hook:** `controller.engageGuidance({ factory, periodTicks, targetSiteId, config })` and `controller.disengageGuidance()` manage live multi-body guidance registration cleanly from the UI.
