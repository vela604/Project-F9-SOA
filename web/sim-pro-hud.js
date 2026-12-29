// Per-screen instrument overlay: gauges, engine layout with throttle arc, time arc.
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const mmss = (s) => `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
const MONO = "'IBM Plex Mono', monospace";
export const UNITS = { 'km/h': 3.6, 'm/s': 1, mph: 2.23694, kn: 1.94384 };

export function drawHud(canvas, d) {
  const W = canvas.clientWidth, H = canvas.clientHeight;
  if (!W || !H) return;
  const dpr = Math.min(2, globalThis.devicePixelRatio || 1);
  if (canvas.width !== Math.round(W * dpr) || canvas.height !== Math.round(H * dpr)) { canvas.width = Math.round(W * dpr); canvas.height = Math.round(H * dpr); }
  const c = canvas.getContext('2d');
  c.setTransform(dpr, 0, 0, dpr, 0, 0);
  c.clearRect(0, 0, W, H);
  c.textAlign = 'center';
  const text = (v, x, y, size, color = '#e6e9ee', face = "'IBM Plex Sans', sans-serif") => { c.fillStyle = color; c.font = `500 ${size}px ${face}`; c.fillText(v, x, y); };
  const arc = (x, y, r, from, to, color, width) => { c.beginPath(); c.arc(x, y, r, from, to); c.strokeStyle = color; c.lineWidth = width; c.stroke(); };
  const disc = (x, y, r, color) => { c.beginPath(); c.arc(x, y, r, 0, Math.PI * 2); c.fillStyle = color; c.fill(); };
  const START = Math.PI * 0.75, SWEEP = Math.PI * 1.5;
  const dial = (x, y, r, f) => {
    disc(x, y, r, 'rgba(15,18,22,.66)');
    arc(x, y, r - 3, START, START + SWEEP, 'rgba(230,233,238,.16)', 3);
    if (f > 0.002) arc(x, y, r - 3, START, START + SWEEP * clamp(f, 0, 1), '#7ea2f0', 3);
  };
  const gauge = (x, y, r, f, value, unit, label) => {
    dial(x, y, r, f);
    text(label, x, y - r * 0.36, Math.max(9, r * 0.2), '#aab2c0');
    text(value, x, y + r * 0.14, r * 0.4, '#fff', MONO);
    text(unit, x, y + r * 0.5, Math.max(9, r * 0.19), '#aab2c0');
  };

  const wide = W >= 760;
  const r = clamp(Math.min(wide ? W / 24 : W / 9.6, H / 9), 24, 66);
  const apex = H - clamp(H * 0.15, 58, 96);
  const gy = wide ? H - r - 14 : apex - r - 32;
  const gx = wide ? [r + 16, 3 * r + 26, W - 3 * r - 26, W - r - 16] : [W / 8, (3 * W) / 8, (5 * W) / 8, (7 * W) / 8];
  const fadeTop = gy - r - 24;
  const shade = c.createLinearGradient(0, fadeTop, 0, H);
  shade.addColorStop(0, 'rgba(10,13,18,0)');
  shade.addColorStop(1, 'rgba(10,13,18,.86)');
  c.fillStyle = shade; c.fillRect(0, fadeTop, W, H - fadeTop);

  const speed = d.speed * UNITS[d.unit];
  gauge(gx[0], gy, r, d.speed / 7800, Math.round(speed).toLocaleString('en-US'), d.unit, 'Speed');
  gauge(gx[1], gy, r, Math.sqrt(d.altitude / 200000), (d.altitude / 1000).toFixed(1), 'km', 'Altitude');
  gauge(gx[3], gy, r, d.fuel, `${Math.round(d.fuel * 100)}%`, `${(d.fuelKg / 1000).toFixed(1)} t`, 'Fuel');

  if (d.showEngines) {
    const lit = d.engines.filter((e) => e.ignited);
    const throttle = lit.length ? lit.reduce((s, e) => s + e.brightness, 0) / lit.length : 0;
    const x = gx[2];
    dial(x, gy, r, throttle);
    const order = ['sl-b', 's1', 'core', 's2', 'sr-b'];
    const cores = [...new Set(d.engines.map((e) => e.stage))].sort((a, b) => order.indexOf(a) - order.indexOf(b));
    const many = cores.length > 1;
    cores.forEach((stage, i) => {
      const set = d.engines.filter((e) => e.stage === stage);
      const mx = set.reduce((s, e) => s + e.nx, 0) / set.length;
      const my = set.reduce((s, e) => s + e.ny, 0) / set.length;
      const reach = Math.max(...set.map((e) => Math.hypot(e.nx - mx, e.ny - my))) || 1;
      const ox = x + (i - (cores.length - 1) / 2) * r * 0.52;
      const spread = r * (many ? 0.21 : 0.52);
      for (const e of set) {
        const px = ox + ((e.nx - mx) / reach) * spread, py = gy - r * 0.08 - ((e.ny - my) / reach) * spread;
        const size = r * (many ? 0.048 : (set.length > 1 ? 0.12 : 0.28));
        disc(px, py, size, `rgba(255,255,255,${clamp(e.brightness, 0, 1)})`);
        arc(px, py, size, 0, Math.PI * 2, 'rgba(230,233,238,.6)', 1);
      }
    });
    text(`${lit.length}/${d.engines.length}  ${Math.round(throttle * 100)}%`, x, gy + r * 0.82, Math.max(9, r * 0.18), '#fff', MONO);
  }

  const half = wide ? W / 2 - (4 * r + 46) : W / 2 - 12;
  const rise = clamp(half * 0.17, 10, 40);
  const R = (half * half + rise * rise) / (2 * rise), cy = apex + R, th = Math.asin(half / R), up = -Math.PI / 2;
  const view = d.t + d.offset;
  arc(W / 2, cy, R, up - th, up, '#e6e9ee', 2);
  arc(W / 2, cy, R, up, up + th, 'rgba(230,233,238,.3)', 1.5);
  let edge = -Infinity;
  for (const m of d.marks) {
    const a = ((m.t - view) * (half / 60)) / R;
    if (Math.abs(a) > th) continue;
    const x = W / 2 + R * Math.sin(a), y = cy - R * Math.cos(a);
    disc(x, y, 4.5, m.t <= d.t ? '#fff' : '#0f1216');
    arc(x, y, 4.5, 0, Math.PI * 2, '#fff', 1.5);
    if (x - edge >= 68) { edge = x; text(m.label, x, y + 19, 10, '#c3cad6'); }
  }
  c.fillStyle = '#7ea2f0'; c.fillRect(W / 2 - 1, apex - 9, 2, 18);
  text(d.offset ? 'Looking back' : d.phase, W / 2, apex - 14, 12);
  text(`T${d.flying ? '+' : '−'}${mmss(Math.max(0, view))}`, W / 2, apex + (H < 420 ? 34 : 46), clamp(H / 22, 18, 30), '#fff', MONO);

  c.textAlign = 'left';
  d.more.forEach(([label, value], i) => {
    const y = Math.max(78, H * 0.2) + i * 34;
    if (y > fadeTop) return;
    text(label, 14, y, 10, '#c3cad6');
    text(value, 14, y + 16, 14, '#fff', MONO);
  });
}
