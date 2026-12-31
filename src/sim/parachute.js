/**
 * Fairing-half recovery parachute. Per body: armed on a safe descent, inflates over PARACHUTE.inflateS,
 * drags at a riser point above the COM (pendulum stability and damping come from the point velocity
 * v + omega x r) and collapses on touchdown or splashdown. Headless, deterministic, snapshot-safe.
 */
import { DT, PARACHUTE } from '../config/constants.js';

const AREA_M2 = (Math.PI / 4) * PARACHUTE.diameterM * PARACHUTE.diameterM;
/** Largest share of the point velocity one tick of canopy drag may remove (explicit-step bound). */
const MAX_DV_FRACTION = 0.5;

const fresh = () => ({ deployed: false, collapsing: false, progress: 0, manual: false });
const smooth = (t) => t * t * (3 - 2 * t);

export function createParachuteSystem() {
  const chutes = new Map(); // body id -> state

  const get = (id) => {
    let c = chutes.get(id);
    if (!c) {
      c = fresh();
      chutes.set(id, c);
    }
    return c;
  };
  /** Inflated drag-area fraction, 0..1. */
  const fraction = (id) => {
    const c = chutes.get(id);
    return c?.deployed ? smooth(c.progress) : 0;
  };

  return {
    fraction,
    state: (id) => (chutes.has(id) ? { ...chutes.get(id), fraction: fraction(id) } : null),
    command(id) { get(id).manual = true; },
    remove: (id) => chutes.delete(id),

    /**
     * Advance one tick.
     * @returns {boolean} true on the tick the canopy is released
     */
    step(id, { aglM, verticalSpeedMps, mach, dynamicPressurePa, grounded }) {
      const c = get(id);
      if (!c.deployed) {
        const wanted = c.manual || aglM <= PARACHUTE.deployAglM;
        if (!wanted || grounded || !(verticalSpeedMps < 0)
          || mach > PARACHUTE.maxDeployMach || dynamicPressurePa > PARACHUTE.maxDeployDynamicPressurePa) return false;
        c.deployed = true;
        return true;
      }
      if (grounded) c.collapsing = true;
      c.progress = c.collapsing
        ? Math.max(0, c.progress - DT / PARACHUTE.collapseS)
        : Math.min(1, c.progress + DT / PARACHUTE.inflateS);
      return false;
    },

    /** Canopy drag in body axes; null while stowed or collapsed. */
    wrench({ body, comRoot, velocityBody: v, omegaBody: w, density }) {
      const f = fraction(body.id);
      if (!(f > 0) || !(density > 0) || !comRoot) return null;
      const r = PARACHUTE.riserAboveComM;
      // v + w x (0, 0, r)
      const px = v[0] + w[1] * r;
      const py = v[1] - w[0] * r;
      const pz = v[2];
      const speed = Math.hypot(px, py, pz);
      if (!(speed > 0)) return null;
      let k = 0.5 * density * PARACHUTE.dragCoefficient * AREA_M2 * f * speed; // N per m/s
      // Effective mass of the riser point along the flow: 1/m + (r x u)' I^-1 (r x u).
      const cx = (-r * py) / speed;
      const cy = (r * px) / speed;
      const i = body.inertiaInv;
      const invMass = 1 / body.mass + cx * (i[0] * cx + i[1] * cy) + cy * (i[3] * cx + i[4] * cy);
      k = Math.min(k, MAX_DV_FRACTION / (invMass * DT));
      const forceBody = Float64Array.of(-k * px, -k * py, -k * pz);
      const torqueBody = Float64Array.of(-r * forceBody[1], r * forceBody[0], 0);
      return { forceBody, torqueBody };
    },

    exportState: () => ({ chutes: [...chutes].map(([id, c]) => [id, { ...c }]) }),
    importState(snap) {
      chutes.clear();
      for (const [id, c] of snap?.chutes ?? []) chutes.set(id, { ...c });
    },
  };
}
