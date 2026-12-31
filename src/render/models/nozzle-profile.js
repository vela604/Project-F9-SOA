// Rao-style thrust-optimised parabola: a quadratic Bezier from the throat flare to the exit lip.
// Visual only. x runs from the throat (0) to the exit plane (length).
export function raoRadius(throatR, exitR, length, x, { flareDeg = 38, exitDeg = 9 } = {}) {
  const mean = (exitR - throatR) / length;
  const flare = Math.max(Math.tan((flareDeg * Math.PI) / 180), mean * 1.6);
  const lip = Math.min(Math.tan((exitDeg * Math.PI) / 180), mean * 0.6);
  const x1 = (exitR - lip * length - throatR) / (flare - lip);
  const r1 = throatR + flare * x1;
  const a = length - 2 * x1;
  const at = Math.min(length, Math.max(0, x));
  const t = Math.abs(a) < 1e-6 ? at / (2 * x1) : (Math.sqrt(Math.max(0, x1 * x1 + a * at)) - x1) / a;
  return (1 - t) * (1 - t) * throatR + 2 * (1 - t) * t * r1 + t * t * exitR;
}
