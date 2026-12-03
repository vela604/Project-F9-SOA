### 2026-12-03 · S07 · by Claude Sonnet 5.5
Did: engine layouts data (octaweb 1+8, MVac 1, Super Heavy 3/10/20 = 33, ship 3+3), RCS layouts + wrench model, cold-gas reference data, separation pusher kept as actuator, constants patch, tests.
Files: src/parts/engine-layout-data.js, rcs.js, rcs-data.js, tests/parts/{engines,actuators,layouts,rcs}.test.mjs, constants.patch.md (apply to src/config/constants.js)
Contracts: none changed. New: rcs.js API (buildRcsLayout, rcsWrench, defineSeparationPusher, getRcsLayout...). Needs DEFAULTS.angles.fullTurnDeg (see constants.patch.md).
Tests: 31/31 pass in an ISOLATED workspace with stub schema.js/constants.js. NOT run: real `npm test`, `npm run check` (repo not available).
Next: run npm test + npm run check in the repo; fix integration failures; engine-data.js raptor-3 exit-diameter note (add FAA EA Appendix G 51.226 in = 1.301 m).
Notes/risks: see Open issues.

#### Open issues (S07)
- Super Heavy outer ring: derived lower-bound radius 4.159 m (20 exit circles of 1.301 m, lip-to-lip) puts exits ~0.31 m beyond the 4.5 m hull radius. Inputs are inconsistent for coplanar exits; layout declares the protrusion allowed (warning). Needs a drawing. Ring radii 0.8 m / 2.4 m are labelled estimates.
- Falcon 9 octaweb ring radius (1.3 m), ship ring radii (0.9 / 2.3 m): estimates. All-engines-gimbal on Falcon 9 is assumed.
- Falcon Heavy layout not built (core-to-core offsets, needs multi-body frame).
- RCS: Falcon 9 thruster count/positions/thrust unpublished; reference layout is generic, engine is the 0.1 N lab thruster. Vehicle-scale thrust not established.
- Merlin 1D sea-level Isp reference is 2.2 % off (known discrepancy, independent check); thrust is within 0.2 %. raptor-3 (sea level) has no datasheet reference row yet.
- Bundled STATE.md in the S07 bundle is the unrelated tuner state; bundler context list should be checked.
