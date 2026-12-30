// Per-screen instrument overlay: gauges, engine layout with throttle arc, time arc.
import { EARTH } from '../src/config/constants.js';

const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
export const mmss = (s) => `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
/** Mission clock, HH:MM:SS. */
export const hms = (s) => `${String(Math.floor(s / 3600)).padStart(2, '0')}:${mmss(Math.floor(s % 3600))}`;
const MONO = "'IBM Plex Mono', monospace";
const SANS = "'IBM Plex Sans', sans-serif";
export const UNITS = { 'km/h': 3.6, 'm/s': 1, mph: 2.23694, kn: 1.94384 };
/** Seconds of history on each side of the timeline arc's centre. */
export const ARC_SPAN_S = 60;
const grouped = (n) => Math.round(n).toLocaleString('en-US');

/** Metres below 10 km, then kilometres, so the pad never reads "0.0 km". */
export function formatAltitude(m) {
  const v = Math.max(0, Number.isFinite(m) ? m : 0);
  if (v < 10000) return [grouped(v), 'm'];
  return [v < 1e6 ? (v / 1000).toFixed(1) : grouped(v / 1000), 'km'];
}

export function formatSpeed(mps, unit) {
  const v = Math.max(0, Number.isFinite(mps) ? mps : 0) * (UNITS[unit] ?? 1);
  return v < 10 ? v.toFixed(1) : grouped(v);
}

/**
 * How far the flight is towards its target orbit, in energy per kilogram. Speed fills with kinetic
 * energy against the vis-viva value at the target perigee; altitude fills with the potential energy
 * gained above the surface against the gain at the target's semi-major axis.
 */
export function orbitEnergy(speedMps, altitudeM, { lowKm = 250, highKm = 250 } = {}) {
  const mu = EARTH.GM, R0 = EARTH.a;
  const rp = R0 + Math.max(0, lowKm) * 1000;
  const a = (rp + R0 + Math.max(0, highKm) * 1000) / 2;
  const kinetic = 0.5 * speedMps ** 2;
  const kineticTarget = 0.5 * mu * (2 / rp - 1 / a);
  const gain = mu * (1 / R0 - 1 / (R0 + Math.max(0, altitudeM)));
  const gainTarget = mu * (1 / R0 - 1 / Math.max(a, R0 + 1000));
  return { speed: clamp(kinetic / kineticTarget || 0, 0, 1), altitude: clamp(gain / gainTarget || 0, 0, 1) };
}

/** Geometry shared by the canvas and the DOM scrub strip laid over the arc. */
export function hudLayout(W, H, topInset = 0) {
  const tiny = H < 270 || W < 300;
  const wide = W >= 640 && H >= 300;
  const arcH = tiny ? 36 : clamp(H * 0.17, 68, 104);
  const apex = H - arcH;
  const r = wide
    ? clamp(Math.min(W / 22, H / 9), 28, 66)
    : clamp(Math.min(W / 9.4, (H - topInset - arcH) * 0.34, H / 8.5), 17, 56);
  const gy = wide ? H - r - 16 : apex - r - (tiny ? 14 : 30);
  const gx = wide ? [r + 16, 3 * r + 28, W - 3 * r - 28, W - r - 16] : [W / 8, (3 * W) / 8, (5 * W) / 8, (7 * W) / 8];
  const half = Math.max(60, wide ? W / 2 - (4 * r + 48) : W / 2 - 12);
  const rise = clamp(half * 0.17, tiny ? 6 : 10, tiny ? 12 : 36);
  return { tiny, wide, apex, r, gy, gx, half, rise };
}

export function drawHud(canvas, d) {
  const W = canvas.clientWidth, H = canvas.clientHeight;
  if (!W || !H) return;
  const dpr = Math.min(2, globalThis.devicePixelRatio || 1);
  if (canvas.width !== Math.round(W * dpr) || canvas.height !== Math.round(H * dpr)) { canvas.width = Math.round(W * dpr); canvas.height = Math.round(H * dpr); }
  const c = canvas.getContext('2d');
  c.setTransform(dpr, 0, 0, dpr, 0, 0);
  c.clearRect(0, 0, W, H);
  const top = d.topInset ?? 0;
  const { tiny, wide, apex, r, gy, gx, half, rise } = hudLayout(W, H, top);

  const text = (v, x, y, size, color = '#f4f6fb', face = SANS, maxWidth = 0) => {
    let px = size;
    c.font = `500 ${px}px ${face}`;
    if (maxWidth) {
      const measured = c.measureText(v).width;
      if (measured > maxWidth) { px = Math.max(7, (px * maxWidth) / measured); c.font = `500 ${px}px ${face}`; }
    }
    c.fillStyle = color;
    c.shadowColor = 'rgba(4,8,20,.75)'; c.shadowBlur = 4;
    c.fillText(v, x, y);
    c.shadowBlur = 0;
  };
  const arc = (x, y, radius, from, to, color, width) => { c.beginPath(); c.arc(x, y, radius, from, to); c.strokeStyle = color; c.lineWidth = width; c.stroke(); };
  const disc = (x, y, radius, color) => { c.beginPath(); c.arc(x, y, radius, 0, Math.PI * 2); c.fillStyle = color; c.fill(); };
  const pill = (v, xRight, y, fill, size = 11) => {
    c.font = `600 ${size}px ${SANS}`;
    const width = Math.min(W - 20, c.measureText(v).width + 18);
    c.beginPath(); c.roundRect(xRight - width, y, width, size + 11, (size + 11) / 2); c.fillStyle = fill; c.fill();
    c.textAlign = 'center';
    text(v, xRight - width / 2, y + size + 4, size, '#fff', SANS, width - 12);
  };
  c.textAlign = 'center';

  // Feather-soft scrim: enough contrast over a daylight sky without a black wall.
  const fadeTop = Math.max(0, gy - r - 36);
  const shade = c.createLinearGradient(0, fadeTop, 0, H);
  shade.addColorStop(0, 'rgba(8,14,30,0)');
  shade.addColorStop(0.45, 'rgba(8,14,30,.24)');
  shade.addColorStop(1, 'rgba(8,14,30,.62)');
  c.fillStyle = shade; c.fillRect(0, fadeTop, W, H - fadeTop);

  const START = Math.PI * 0.75, SWEEP = Math.PI * 1.5;
  const stroke = Math.max(2.5, r * 0.07);
  const small = r < 30;
  c.lineCap = 'round';
  const dial = (x, y, f, color) => {
    disc(x, y, r, 'rgba(12,18,34,.64)');
    arc(x, y, r - 0.5, 0, Math.PI * 2, 'rgba(255,255,255,.28)', 1);
    arc(x, y, r - stroke - 1, START, START + SWEEP, 'rgba(255,255,255,.17)', stroke);
    if (f > 0.002) arc(x, y, r - stroke - 1, START, START + SWEEP * clamp(f, 0, 1), color, stroke);
  };
  const gauge = (x, f, value, unit, label, color = '#8fb0ff') => {
    dial(x, gy, f, color);
    if (!small) text(label, x, gy - r * 0.34, Math.max(9, r * 0.2), '#c4cde0');
    text(value, x, gy + (small ? r * 0.04 : r * 0.14), Math.max(10, r * 0.4), '#fff', MONO, r * 1.45);
    text(unit, x, gy + r * (small ? 0.46 : 0.48), Math.max(8, r * 0.19), '#c4cde0', SANS, r * 1.2);
  };

  const energy = orbitEnergy(d.speed, d.altitude, d.target);
  gauge(gx[0], energy.speed, formatSpeed(d.speed, d.unit), d.unit, 'Speed');
  if (d.frameTag) text(d.frameTag, gx[0], gy + r * 0.78, Math.max(7.5, r * 0.16), '#9db8ff', MONO);
  const [altValue, altUnit] = formatAltitude(d.altitude);
  gauge(gx[1], energy.altitude, altValue, altUnit, 'Altitude');
  gauge(gx[3], d.fuel, `${Math.round(d.fuel * 100)}%`, `${(d.fuelKg / 1000).toFixed(1)} t`, 'Fuel', d.fuel < 0.1 ? '#f0b45a' : '#8fb0ff');

  if (d.showEngines) {
    const lit = d.engines.filter((e) => e.ignited);
    const throttle = lit.length ? lit.reduce((s, e) => s + e.brightness, 0) / lit.length : 0;
    const x = gx[2];
    const sweep = c.createLinearGradient(x - r, gy + r, x + r, gy - r);
    sweep.addColorStop(0, '#4f7de8');
    sweep.addColorStop(1, '#fff0c9');
    c.shadowColor = 'rgba(255,214,140,.8)'; c.shadowBlur = 0;
    dial(x, gy, 0, sweep);
    if (throttle > 0.002) {
      c.shadowBlur = 7;
      arc(x, gy, r - stroke - 1, START, START + SWEEP * clamp(throttle, 0, 1), sweep, stroke);
      c.shadowBlur = 0;
    }
    const groups = new Map();
    for (const e of d.engines) { if (!groups.has(e.stage)) groups.set(e.stage, []); groups.get(e.stage).push(e); }
    const cores = [...groups.values()].map((set) => ({
      set,
      mx: set.reduce((s, e) => s + e.nx, 0) / set.length,
      my: set.reduce((s, e) => s + e.ny, 0) / set.length,
    })).sort((a, b) => a.mx - b.mx);
    const many = cores.length > 1;
    cores.forEach(({ set, mx, my }, i) => {
      const reach = Math.max(...set.map((e) => Math.hypot(e.nx - mx, e.ny - my))) || 1;
      const ox = x + (i - (cores.length - 1) / 2) * r * 0.5;
      const spread = r * (many ? 0.18 : 0.44);
      for (const e of set) {
        const px = ox + ((e.nx - mx) / reach) * (set.length > 1 ? spread : 0);
        const py = gy - ((e.ny - my) / reach) * (set.length > 1 ? spread : 0);
        const size = Math.max(1, r * (many ? 0.047 : (set.length > 1 ? 0.11 : 0.27)));
        disc(px, py, size, 'rgba(255,255,255,.1)');
        if (e.ignited) disc(px, py, size, `rgba(255,236,196,${clamp(0.25 + e.brightness * 0.75, 0, 1)})`);
        arc(px, py, size, 0, Math.PI * 2, 'rgba(235,240,250,.65)', 1);
      }
    });
  }

  // Timeline arc.
  const R = (half * half + rise * rise) / (2 * rise), cy = apex + R, th = Math.asin(half / R), up = -Math.PI / 2;
  const view = d.replay ? d.t : d.t + d.offset;
  arc(W / 2, cy, R, up - th, up, '#f4f6fb', 2);
  arc(W / 2, cy, R, up, up + th, 'rgba(244,246,251,.34)', 1.5);
  const past = !d.replay && d.offset < -0.25 ? d.marks.filter((m) => m.t <= view + 0.25).at(-1) : null;
  let edge = -Infinity;
  for (const m of d.marks) {
    const a = ((m.t - view) * (half / ARC_SPAN_S)) / R;
    if (Math.abs(a) > th) continue;
    const x = W / 2 + R * Math.sin(a), y = cy - R * Math.cos(a);
    if (m === past) arc(x, y, 8, 0, Math.PI * 2, '#8fb0ff', 2.5);
    disc(x, y, tiny ? 3 : 4.5, m.t <= d.t ? '#fff' : '#0f1830');
    arc(x, y, tiny ? 3 : 4.5, 0, Math.PI * 2, '#fff', 1.5);
    if (!tiny && x - edge >= 74) { edge = x; text(m.label, x, y + 18, 10, '#dbe2f0'); }
  }
  c.fillStyle = '#8fb0ff'; c.fillRect(W / 2 - 1, apex - 8, 2, 16);
  if (!tiny) {
    const head = past ? `${past.label} at T+${hms(Math.max(0, past.t))}` : (!d.replay && d.offset < -0.25 ? 'Looking back. Gauges stay live.' : d.phase);
    text(head, W / 2, apex - 13, 12, '#fff', SANS, half * 2);
  }
  const clockSize = tiny ? 13 : clamp(H / 24, 17, 28);
  text(`T${d.flying ? '+' : '−'}${hms(Math.max(0, view))}`, W / 2, H - (tiny ? 7 : 16), clockSize, '#fff', MONO);

  if (d.replay) pill('REPLAY', W - 8 - (d.badgeInset ?? 0), top + 4, 'rgba(176,96,8,.92)', tiny ? 9 : 11);
  if (d.siteName) pill(`Viewing ${d.siteName}. Gauges: rocket`, W - 8, top + (d.replay ? 28 : 4), 'rgba(34,52,92,.86)', tiny ? 9 : 11);

  // Telemetry column, floating straight on the scene: a dark halo keeps it legible over day sky
  // and space alike. Stacked when there is room, one line per value when there is not.
  if (d.more.length) {
    const first = top + 8;
    const hint = d.targetLabel ? 14 : 0;
    const room = gy - r - 10 - first - hint;
    const stacked = d.more.length * 32 <= room;
    const step = stacked ? 32 : 15;
    const perColumn = Math.max(1, Math.floor(room / step));
    const columnW = stacked ? 104 : Math.min(150, (W - 16) / 2);
    const columns = Math.min(Math.ceil(d.more.length / perColumn), Math.max(1, Math.floor((W - 16) / columnW)));
    const shown = d.more.slice(0, columns * perColumn);
    if (room >= step && shown.length) {
      const float = (v, x, y, size, color, face, maxWidth) => {
        let px = size;
        c.font = `600 ${px}px ${face}`;
        const measured = c.measureText(v).width;
        if (maxWidth && measured > maxWidth) { px = Math.max(7, (px * maxWidth) / measured); c.font = `600 ${px}px ${face}`; }
        c.lineJoin = 'round'; c.lineWidth = 2.5; c.strokeStyle = 'rgba(4,8,20,.42)';
        c.strokeText(v, x, y);
        c.shadowColor = 'rgba(4,8,20,.9)'; c.shadowBlur = 8;
        c.fillStyle = color; c.fillText(v, x, y);
        c.shadowBlur = 2; c.shadowOffsetY = 1; c.fillText(v, x, y);
        c.shadowBlur = 0; c.shadowOffsetY = 0;
      };
      const rows = Math.min(perColumn, shown.length);
      c.textAlign = 'left';
      c.shadowColor = 'rgba(4,8,20,.8)'; c.shadowBlur = 3;
      for (let k = 0; k < columns; k += 1) {
        c.fillStyle = '#8fb0ff';
        c.fillRect(9 + k * columnW, first + 4, 1.5, Math.min(perColumn, shown.length - k * perColumn) * step - 4);
      }
      c.shadowBlur = 0;
      shown.forEach(([label, value], i) => {
        const x = 16 + Math.floor(i / perColumn) * columnW;
        const y = first + (i % perColumn) * step;
        if (stacked) {
          float(label, x, y + 13, 10, '#e4eaf8', SANS, columnW - 12);
          float(value, x, y + 28, 13, '#fff', MONO, columnW - 12);
        } else {
          float(label, x, y + 12, 9.5, '#e4eaf8', SANS, columnW * 0.52);
          float(value, x + columnW * 0.55, y + 12, 10, '#fff', MONO, columnW * 0.4);
        }
      });
      if (d.targetLabel) float(`Arcs: energy to ${d.targetLabel}`, 9, first + rows * step + 12, 9.5, '#cfdcff', SANS, W - 18);
    }
  }
}
