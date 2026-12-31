// Per-screen instrument overlay: gauges, engine layout with throttle arc, time arc.
import { EARTH } from '../../src/config/constants.js';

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
  // A wide, short pane: gauges go to the left edge and the timeline arc stands on the right.
  if (W >= 520 && H >= 200 && H <= 520 && W / H >= 1.7) {
    const r = clamp((H - topInset - 28) / 4.4, 17, 46);
    const low = H - r - 10, high = low - 2 * r - 8, left = r + 10, next = 3 * r + 18;
    const half = Math.max(50, (H - topInset - 64) / 2), rise = clamp(half * 0.17, 8, 22);
    return { side: true, tiny, wide: false, r, gx: [left, left, next, next], gys: [high, low, high, low], gy: high,
      half, rise, mid: topInset + 14 + half, apexX: W - rise - 14, apex: H };
  }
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
  return { side: false, tiny, wide, apex, r, gy, gys: [gy, gy, gy, gy], gx, half, rise };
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
  const { side, tiny, apex, r, gy, gys, gx, half, rise, mid, apexX } = hudLayout(W, H, top);

  const text = (v, x, y, size, color = '#f4f6fb', face = SANS, maxWidth = 0) => {
    let px = size;
    c.font = `500 ${px}px ${face}`;
    if (maxWidth) {
      const measured = c.measureText(v).width;
      if (measured > maxWidth) { px = Math.max(7, (px * maxWidth) / measured); c.font = `500 ${px}px ${face}`; }
    }
    c.fillStyle = color;
    c.shadowColor = 'rgba(4,8,20,.75)'; c.shadowBlur = 2;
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
  if (!side) { c.fillStyle = shade; c.fillRect(0, fadeTop, W, H - fadeTop); }
  else {
    const edge = c.createLinearGradient(W - 190, 0, W, 0);
    edge.addColorStop(0, 'rgba(8,14,30,0)'); edge.addColorStop(1, 'rgba(8,14,30,.55)');
    c.fillStyle = edge; c.fillRect(W - 190, top, 190, H - top);
  }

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
  const gauge = (i, f, value, unit, label, color = '#8fb0ff') => {
    const x = gx[i], gy = gys[i];
    dial(x, gy, f, color);
    if (!small) text(label, x, gy - r * 0.34, Math.max(9, r * 0.2), '#c4cde0');
    text(value, x, gy + (small ? r * 0.04 : r * 0.14), Math.max(10, r * 0.4), '#fff', MONO, r * 1.45);
    text(unit, x, gy + r * (small ? 0.46 : 0.48), Math.max(8, r * 0.19), '#c4cde0', SANS, r * 1.2);
  };

  const energy = orbitEnergy(d.speed, d.altitude, d.target);
  gauge(0, energy.speed, formatSpeed(d.speed, d.unit), d.unit, 'Speed');
  if (d.frameTag) text(d.frameTag, gx[0], gys[0] + r * 0.78, Math.max(7.5, r * 0.16), '#9db8ff', MONO);
  const [altValue, altUnit] = formatAltitude(d.altitude);
  gauge(1, energy.altitude, altValue, altUnit, 'Altitude');
  gauge(3, d.fuel, `${Math.round(d.fuel * 100)}%`, `${(d.fuelKg / 1000).toFixed(1)} t`, 'Fuel', d.fuel < 0.1 ? '#f0b45a' : '#8fb0ff');

  if (d.showEngines) {
    const lit = d.engines.filter((e) => e.ignited);
    const throttle = lit.length ? lit.reduce((s, e) => s + e.brightness, 0) / lit.length : 0;
    const x = gx[2], gy = gys[2];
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

  // Timeline arc. On a side arc the future is at the top.
  const view = d.replay ? d.t : d.t + d.offset;
  const past = !d.replay && d.offset < -0.25 ? d.marks.filter((m) => m.t <= view + 0.25).at(-1) : null;
  const headline = past ? `${past.label} at T+${hms(Math.max(0, past.t))}` : (!d.replay && d.offset < -0.25 ? 'Looking back. Gauges stay live.' : d.phase);
  const clock = `T${d.flying ? '+' : '−'}${hms(Math.max(0, view))}`;
  if (side) {
    const R = (half * half + rise * rise) / (2 * rise), cx = apexX + R, th = Math.asin(half / R), west = Math.PI;
    arc(cx, mid, R, west - th, west, '#f4f6fb', 2);
    arc(cx, mid, R, west, west + th, 'rgba(244,246,251,.34)', 1.5);
    c.textAlign = 'right';
    let edge = Infinity;
    for (const m of d.marks) {
      const a = ((m.t - view) * (half / ARC_SPAN_S)) / R;
      if (Math.abs(a) > th) continue;
      const x = cx - R * Math.cos(a), y = mid - R * Math.sin(a);
      if (m === past) arc(x, y, 8, 0, Math.PI * 2, '#8fb0ff', 2.5);
      disc(x, y, 4, m.t <= d.t ? '#fff' : '#0f1830');
      arc(x, y, 4, 0, Math.PI * 2, '#fff', 1.5);
      // Marks arrive oldest first, so each label must sit clear above the last one.
      if (edge - y >= 16 && Math.abs(y - mid) > 14) { edge = y; text(m.label, x - 10, y + 4, 10, '#dbe2f0', SANS, 110); }
    }
    c.fillStyle = '#8fb0ff'; c.fillRect(apexX - 8, mid - 1, 16, 2);
    text(headline, apexX - 14, mid + 4, 12, '#fff', SANS, 150);
    text(clock, W - 10, H - 10, clamp(H / 18, 14, 22), '#fff', MONO);
    c.textAlign = 'center';
  } else {
    const R = (half * half + rise * rise) / (2 * rise), cy = apex + R, th = Math.asin(half / R), up = -Math.PI / 2;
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
      text(headline, W / 2, apex - 13, 12, '#fff', SANS, half * 2);
    }
    const clockSize = tiny ? 13 : clamp(H / 24, 17, 28);
    text(clock, W / 2, H - (tiny ? 7 : 16), clockSize, '#fff', MONO);
  }

  const hasHeading = Number.isFinite(d.heading);
  if (d.replay) pill('REPLAY', W - (side ? 60 : 8) - (d.badgeInset ?? 0), top + (hasHeading ? 32 : 4), 'rgba(176,96,8,.92)', tiny ? 9 : 11);
  if (d.siteName) pill(`Viewing ${d.siteName}. Gauges: rocket`, W - (side ? 60 : 8), top + (hasHeading ? 32 : 4) + (d.replay ? 24 : 0), 'rgba(34,52,92,.86)', tiny ? 9 : 11);

  // Compass tape: the camera heading, the same source the 2D page uses.
  if (hasHeading && !tiny) {
    const cw = Math.min(200, W * 0.46), y = top + 4, mid = W / 2;
    c.fillStyle = 'rgba(10,16,32,.5)'; c.beginPath(); c.roundRect(mid - cw / 2, y, cw, 24, 8); c.fill();
    const names = { 0: 'N', 45: 'NE', 90: 'E', 135: 'SE', 180: 'S', 225: 'SW', 270: 'W', 315: 'NW' };
    for (let a = Math.ceil((d.heading - 60) / 15) * 15; a <= d.heading + 60; a += 15) {
      const x = mid + ((a - d.heading) / 60) * (cw / 2 - 10), name = names[((a % 360) + 360) % 360];
      if (name) text(name, x, y + 16, 11, name === 'N' ? '#ffb4a0' : '#fff');
      else { c.fillStyle = 'rgba(255,255,255,.45)'; c.fillRect(x, y + 9, 1, 6); }
    }
    c.fillStyle = '#8fb0ff'; c.fillRect(mid - 1, y + 20, 2, 7);
  }

  // Telemetry: a label/value list when there is room, two compact columns when there is not.
  if (d.more.length && side && W < 800) {
    // Small side pane: two lines along the bottom keep the middle clear for the vehicle.
    const x0 = 4 * r + 32, width = W - x0 - 126, cols = width >= 330 ? 3 : 2;
    const cw = (width - 8) / cols, y0 = H - 40;
    if (cw >= 90) {
      c.fillStyle = 'rgba(10,16,32,.5)'; c.beginPath(); c.roundRect(x0, y0, width, 34, 8); c.fill();
      d.more.slice(0, cols * 2).forEach(([label, value], i) => {
        const x = x0 + 8 + (i % cols) * cw, y = y0 + 14 + Math.floor(i / cols) * 14;
        c.textAlign = 'left'; text(label, x, y, 9, '#b9c4dc', SANS, cw * 0.5);
        c.textAlign = 'right'; text(value, x + cw - 8, y, 9, '#fff', MONO, cw * 0.46);
      });
    }
  } else if (d.more.length) {
    const first = top + (hasHeading && !tiny ? 36 : 8);
    const left = side ? 4 * r + 36 : 8;
    const room = side ? H - first - 8 : gy - r - 10 - first;
    const columns = d.more.length * 18 + 10 <= room && W >= 420 ? 1 : 2;
    const step = columns === 1 ? 18 : 15;
    const width = Math.min(columns === 1 ? 184 : 300, side ? W - left - 190 : W - 16);
    const rows = Math.min(Math.ceil(d.more.length / columns), Math.floor((room - 10) / step));
    if (rows > 0 && width >= 150) {
      const cw = (width - 16) / columns;
      c.fillStyle = 'rgba(10,16,32,.46)'; c.beginPath(); c.roundRect(left, first, width, rows * step + 8, 8); c.fill();
      d.more.slice(0, rows * columns).forEach(([label, value], i) => {
        const x = left + 8 + Math.floor(i / rows) * cw, y = first + 16 + (i % rows) * step;
        const size = columns === 1 ? 11 : 9.5;
        c.textAlign = 'left'; text(label, x, y, size, '#b9c4dc', SANS, cw * 0.5);
        c.textAlign = 'right'; text(value, x + cw - 8, y, size, '#fff', MONO, cw * 0.46);
      });
      }
      }

      // Compact 2-section Nature Wind card: Altitude Range (top) + Live Current Wind (bottom).
      // Guidance estimate deltas (+/-x) will append beside Nature telemetry once GNC is added.
      if (d.wind && !tiny) {
        const w = d.wind;
        const cardW = Math.min(204, W - 16);
        const cardH = 74;
        const firstY = top + (hasHeading ? 36 : 8);
        const leftX = side ? 4 * r + 36 : 8;
        let boxY = firstY;
        if (d.more.length && !(side && W < 800)) {
          const room = side ? H - firstY - 8 : gy - r - 10 - firstY;
          const cols = d.more.length * 18 + 10 <= room && W >= 420 ? 1 : 2;
          const stp = cols === 1 ? 18 : 15;
          const rws = Math.min(Math.ceil(d.more.length / cols), Math.floor((room - 10) / stp));
          if (rws > 0) boxY = firstY + rws * stp + 14;
        }
        const maxBottom = side ? H - 46 : gy - r - 10;
        if (boxY + cardH <= maxBottom && cardW >= 156) {
          const [altV, altU] = formatAltitude(w.altitudeM);
          c.fillStyle = 'rgba(10,16,32,.52)';
          c.beginPath(); c.roundRect(leftX, boxY, cardW, cardH, 8); c.fill();
          c.strokeStyle = 'rgba(255,255,255,.12)'; c.lineWidth = 1; c.stroke();

          // Top section: Nature wind speed range at current altitude
          c.textAlign = 'left';
          text('WIND RANGE (' + altV + ' ' + altU + ')', leftX + 8, boxY + 14, 9, '#9db8ff', SANS, cardW - 16);
          const rangeTxt = w.mode === 'none'
            ? 'Off (0.0 m/s)'
            : (w.mode === 'stochastic'
              ? w.minSpeedMps.toFixed(1) + '–' + w.maxSpeedMps.toFixed(1) + ' m/s'
              : w.minSpeedMps.toFixed(1) + ' m/s (' + w.mode + ')');
          text('Range', leftX + 8, boxY + 29, 10, '#b9c4dc', SANS, 52);
          c.textAlign = 'right';
          text(rangeTxt, leftX + cardW - 8, boxY + 29, 10, '#fff', MONO, cardW - 64);

          // Divider between Range and Current
          c.fillStyle = 'rgba(255,255,255,.14)';
          c.fillRect(leftX + 8, boxY + 36, cardW - 16, 1);

          // Bottom section: Nature current live wind speed & direction
          c.textAlign = 'left';
          text('WIND CURRENT', leftX + 8, boxY + 49, 9, '#f0b45a', SANS, cardW - 16);
          text('Actual', leftX + 8, boxY + 64, 10, '#b9c4dc', SANS, 52);
          c.textAlign = 'right';
          const actualTxt = w.currentSpeedMps < 0.05
            ? 'Calm (0.0 m/s)'
            : w.currentSpeedMps.toFixed(1) + ' m/s · ' + Math.round(w.currentFromDeg) + '° ' + w.currentCompass;
          text(actualTxt, leftX + cardW - 8, boxY + 64, 10, '#fff', MONO, cardW - 64);
          c.textAlign = 'center';
        }
      }
      }
