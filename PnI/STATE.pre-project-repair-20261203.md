# tuner/STATE.md — Step 5 (config + scoring) DONE; architecture = guided search

## Decision
CMA-ES hata diya. Guided search (see PROMPT.md v2). Last-mile polish = lattice pattern-search.

## Step 5 changes (this chat)
- config: stage_burn_aoa_margin tunables se hata, fixed me 0.0001; bias quantum 0.0001, bounds [-2, 2.5].
- config: `cma` + `phases` sections hata, `guided` section add (step ladders, E band placeholders, MECO warm starts, checkpoint flag).
- scoring weights: apogee/perigee 1000->3000, ecc 500->1500, time 0.001->0.0005 /s (fuel 0.01/kg unchanged). Hierarchy tests pass.
- evaluator.js: margin tunable removed from snapValues; worker count now from evaluator.parallelWorkers (cma key gone).
- test-evaluator.js: updated for 4 tunables; stale "maxQ/maxG placeholder" test fixed (limits are enforced since Step 3; that failure pre-dated this step).
- Offline tests: 27/27 pass. Live (real sim) NOT run here: js/ tree not available in this workspace.

## Open / next
- Step 4: checkpoint feasibility. Measure WALL speedup first ("590s->110s = 40x" is ~5x sim-time). Needs real sim.
- Step 6: E(A,bias) mapper; calibrate E_min/E_max from manual best.
