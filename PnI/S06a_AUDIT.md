# S06a independent audit (commit cde06d9)

Scope: `src/math/geometry.js`, `src/parts/tanks.js`, their tests. Method: read all 22 files, probed the
code with scripts, then fixed and re-verified. I ran 75 tests in a scratch repo (only the uploaded files
plus a throw-away `units.js` stub, because `src/config/units.js` was NOT in the bundle). I did **not** run the
full project suite or the real `npm run check`.

## Findings

| # | Sev | Finding (verified) | Fix |
|---|-----|--------------------|-----|
| 1 | High | `pressureQualified: true` on barrel and domes, `fullyPressureQualified: true` for a domed tank, although S06a does no buckling/knuckle/weld/fatigue check. Dome with compressive hoop was still `pressureQualified: true`. | Flag removed. Every segment has `status` + `sized`; `pressureQualified` is always `false`; `wall.qualificationGaps` lists what is not assessed. |
| 2 | High | Cavity dome was a scaled ellipsoid (a-t, b-t). Cavity volume error 0.1-0.15% typical but **2.0%** for a 1.83 m x 0.3 m dome; dome wall mass (area x t) was **9.3% above** outer-minus-cavity. Propellant capacity and dry mass inconsistent. | New exact inward normal offset (`ellipsoidDome({inset})`), verified to 4.5e-12 against brute-force integration. Walls are now exact outer-minus-cavity solids; `V_envelope = V_wall + V_cavity` to 3e-14. |
| 3 | High | Dome sized on largest *tension* only. At a 2:1 head the equator is biaxial tension/compression (N_phi=pa/2, N_theta=-pa): von Mises = sqrt(1.75) pa, ~32% above the apex value. Wall under-sized for yield. | Size on max(principal tension, von Mises). Radicand is convex in Q^2, so the maximum is at apex or equator (closed form, dense-scan test). Compression still reported as `membraneSizedKnuckleUnchecked`; buckling not claimed. |
| 4 | High | Flat bulkhead = barrel thickness (2 mm) placeholder. Real elastic plate bending at R=1 m, 3 bar, Al-Li needs ~45 mm: mass 17 kg vs ~385 kg per plate. Plate was also the full outer radius, double counting the barrel rim. | Kirchhoff plate sizing `t = r sqrt(beta p SF / sigma)`, `bulkheadPlateCoefficient` param (0.75 clamped ... 1.2375 simply supported, default). Plate is a disc of the barrel inner radius. Still never "qualified". |
| 5 | Med | Baffles could overlap (identical baffles double-subtracted volume and double-counted dry mass). | Overlap rejected; touching allowed. |
| 6 | Med | `holeRadius` default 0 gave a solid full-span disc: closes the cavity, propellant cannot cross, fill model ignores it. | Open flow area (hole, `rimClearance`, or curved-wall gap) must be > 0; `openArea`, `openAreaFraction` reported. |
| 7 | Med | Zero pressure inconsistent: `meop=0` with domes threw an opaque error from a helper; flat tank worked; `meop=0` + gauge 0 threw from `ring.length`. | `meop = 0` is a vented tank sized by minimum gauge; zero thickness gives a readable error; ullage pressure must be <= MEOP (<= ambient when MEOP is 0). |
| 8 | Med | `subtractMassProperties` returned negative inertia / NaN silently for non-contained or malformed parts; `combineMassProperties` did not check Izz <= 2 Ixx. | Shared `assertMassProperties`; remainder must be physical (non-negative moments, triangle inequality, volume); round-off clamped, garbage rejected. |
| 9 | Med | Explicit `allowableStressPa` bypassed all material checks: LI-900 tile (max 469 kPa) accepted at 200 MPa; no provenance/temperature info; composites treated as isotropic silently. | Allowable may not exceed the strongest catalogued strength; `allowable` carries criterion, reference condition/temperature, spec status and `caveats` (e.g. room-temperature yield used for 90 K LOX, orthotropic not modelled). |
| 10 | Med | Per-state cost ~4 ms (64-step bisection x full integrals): unaffordable if S08 re-evaluates tanks per tick at 100 Hz. | Safeguarded Newton `invertMonotone`, cached cumulative volumes, one `shape.at` per node, one quadrature panel for straight shapes: ~0.5 ms, residual 1e-15. |
| 11 | Low | `ullage.pressure` could exceed MEOP (ullage density from an impossible pressure). | Rejected (see 7). |
| 12 | Low | Body queries returned 0 for `NaN` bounds. Radial steps at wall joints were invisible to baffle fit. | Non-finite bounds throw; new `minRadiusBetween` sees both sides of a step. |
| 13 | Low | Thin-wall limits only checked for the (now removed) offset approximation; none for membrane theory. | Per-segment `thinWall` ratio vs 0.1 (shell) / 0.2 (plate); beyond it a dome/plate is `sized: false` with a warning; folding offset throws. |

## Leads that are NOT defects
- **Dome membrane formulas** (N_phi, N_theta, compression onset angle) are correct; re-derived from cap equilibrium and R1 = Q^3/(ab), R2 = aQ/b.
- **Barrel hoop with outer radius** is conservative against Lame at every thickness (tested up to t/R = 0.11); only reported as `membraneSizedThickWall`.
- **Barrel sized on hoop, not von Mises**: conservative by ~13% vs von Mises; it is Plan §5's locked formula.
- **Stepped inner radius where dome and barrel thickness differ** is physical (flush outer skin); kept and now handled.
- **Gauss-Legendre rule, solid/shell inertia integrals, parallel-axis algebra**: correct. Existing 14 geometry tests unchanged and passing.
- **Default fill 1 (no ullage)** is a documented choice, not a bug.

## Known remaining limits
Buckling, knuckle bending, welds, fatigue, flat-plate edge moment/deflection, slosh and baffle loads, temperature-corrected allowables are not modelled (listed in `wall.qualificationGaps`). Constants `0.1`, `0.2`, `10 K` are local model-validity limits in `tanks.js` (not added to `constants.js`, to avoid touching an S01 file).

## Contract changes (tanks)
Removed: `wall.fullyPressureQualified`, `*.pressureQualified: true`, `geometry.shells`, flat-bulkhead `sizingBasis: 'unqualified-mass-placeholder'`/`note`. Added: `status`, `sized`, `wall.allSegmentsSized`, `wall.qualificationGaps`, `thinWall`, `allowable.{criterion,caveats,...}`, `bulkheadPlateCoefficient` param, baffle `rimClearance/openArea/openAreaFraction`, piece `volume/status/outerArea`, `geometry.walls`. `geometry.js`: `ellipsoidDome.inset`, `assertMassProperties`, `invertMonotone`, body `minRadiusBetween`, `crossSectionAt`.
