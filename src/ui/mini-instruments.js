/**
 * ZADS-4C mini flight instruments — SpaceX-style 2D-canvas attitude sphere and engine basal
 * view. Pure Canvas2D, zero WebGL contexts, zero `'three'` imports: works on every phone and
 * degrades to a silent no-op when a canvas has no 2D context (Node headless tests).
 */

const SIZE = 116;
const HALF = SIZE / 2;
const SPHERE_R = 52;
const VIEW_PITCH = (22 * Math.PI) / 180;
const VIEW_YAW = (-28 * Math.PI) / 180;

const TAU = Math.PI * 2;

function finiteOr(value, fallback) {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function clamp(value, lo, hi) {
  return value < lo ? lo : (value > hi ? hi : value);
}

function ensureContext(canvas) {
  if (!canvas || typeof canvas.getContext !== 'function') return null;
  let ctx = null;
  try {
    ctx = canvas.getContext('2d');
  } catch {
    return null;
  }
  if (!ctx) return null;
  const dpr = Math.max(1, Math.min(2, Number(globalThis.devicePixelRatio) || 1));
  const pixels = Math.round(SIZE * dpr);
  if (canvas.width !== pixels) canvas.width = pixels;
  if (canvas.height !== pixels) canvas.height = pixels;
  if (typeof ctx.setTransform === 'function') ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  else if (typeof ctx.scale === 'function') ctx.scale(dpr, dpr);
  if (typeof ctx.clearRect === 'function') ctx.clearRect(0, 0, SIZE, SIZE);
  return ctx;
}

function roundRectPath(ctx, x, y, w, h, r) {
  const radius = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + radius, y);
  ctx.lineTo(x + w - radius, y);
  ctx.quadraticCurveTo(x + w, y, x + w, y + radius);
  ctx.lineTo(x + w, y + h - radius);
  ctx.quadraticCurveTo(x + w, y + h, x + w - radius, y + h);
  ctx.lineTo(x + radius, y + h);
  ctx.quadraticCurveTo(x, y + h, x, y + h - radius);
  ctx.lineTo(x, y + radius);
  ctx.quadraticCurveTo(x, y, x + radius, y);
  ctx.closePath();
}

/* ─────────────────────────────────────────────────────────── attitude sphere ── */

function axesOf(tele) {
  const la = tele?.localAxes;
  const safe = (value, fallback) => (
    value && value.length >= 3 && Number.isFinite(value[0]) && Number.isFinite(value[1]) && Number.isFinite(value[2])
      ? value
      : fallback
  );
  return {
    nose: safe(la?.nose, [0, 1, 0]),
    xAxis: safe(la?.xAxis, [1, 0, 0]),
    yAxis: safe(la?.yAxis, [0, 0, 1]),
  };
}

function bodyToLocal(axes, bx, by, bz) {
  const { nose, xAxis, yAxis } = axes;
  return [
    bx * xAxis[0] + by * yAxis[0] + bz * nose[0],
    bx * xAxis[1] + by * yAxis[1] + bz * nose[1],
    bx * xAxis[2] + by * yAxis[2] + bz * nose[2],
  ];
}

function localToView(local) {
  const e = local[0];
  const u = local[1];
  const n = local[2];
  const cosY = Math.cos(VIEW_YAW);
  const sinY = Math.sin(VIEW_YAW);
  const cosP = Math.cos(VIEW_PITCH);
  const sinP = Math.sin(VIEW_PITCH);
  const rx = cosY * e - sinY * n;
  const depth0 = sinY * e + cosY * n;
  const ry = u * cosP - depth0 * sinP;
  const rz = u * sinP + depth0 * cosP;
  return [rx, ry, rz];
}

function projectLocal(local, scale) {
  const v = localToView(local);
  return { x: HALF + v[0] * scale, y: HALF - v[1] * scale, depth: v[2] };
}

function parseHex(hex) {
  const clean = String(hex).replace('#', '');
  const full = clean.length === 3
    ? clean.split('').map((c) => c + c).join('')
    : clean.padEnd(6, '0').slice(0, 6);
  return [
    parseInt(full.slice(0, 2), 16) || 0,
    parseInt(full.slice(2, 4), 16) || 0,
    parseInt(full.slice(4, 6), 16) || 0,
  ];
}

function shaded(hex, factor, alpha = 1) {
  const [r, g, b] = parseHex(hex);
  const f = clamp(factor, 0, 1.4);
  const rr = Math.min(255, Math.round(r * f));
  const gg = Math.min(255, Math.round(g * f));
  const bb = Math.min(255, Math.round(b * f));
  return `rgba(${rr}, ${gg}, ${bb}, ${alpha})`;
}

/* Minimal polygon primitives (body coordinates: +X roll reference, +Y lateral, +Z nose). */

function addTube(faces, {
  z0, z1, r0, r1, sides = 10, color, startAngle = 0, sweep = TAU, capTop = true, capBottom = true,
}) {
  const ring0 = [];
  const ring1 = [];
  for (let i = 0; i < sides; i += 1) {
    const a = startAngle + (sweep * i) / sides;
    ring0.push([Math.cos(a) * r0, Math.sin(a) * r0, z0]);
    ring1.push([Math.cos(a) * r1, Math.sin(a) * r1, z1]);
  }
  for (let i = 0; i < sides; i += 1) {
    const j = (i + 1) % sides;
    const p0 = ring0[i];
    const p1 = ring0[j];
    const p2 = ring1[j];
    const p3 = ring1[i];
    if (r1 <= 1e-6) faces.push({ points: [p0, p1, [0, 0, z1]], color });
    else if (r0 <= 1e-6) faces.push({ points: [[0, 0, z0], p1, p2], color });
    else faces.push({ points: [p0, p1, p2, p3], color });
  }
  if (capTop && r1 > 1e-6 && sweep >= TAU - 1e-6) faces.push({ points: ring1.slice(), color });
  if (capBottom && r0 > 1e-6 && sweep >= TAU - 1e-6) faces.push({ points: ring0.slice().reverse(), color });
}

function addBox(faces, { cx, cy, cz, dx, dy, dz, color }) {
  const hx = dx / 2;
  const hy = dy / 2;
  const hz = dz / 2;
  const p = [
    [cx - hx, cy - hy, cz - hz], [cx + hx, cy - hy, cz - hz],
    [cx + hx, cy + hy, cz - hz], [cx - hx, cy + hy, cz - hz],
    [cx - hx, cy - hy, cz + hz], [cx + hx, cy - hy, cz + hz],
    [cx + hx, cy + hy, cz + hz], [cx - hx, cy + hy, cz + hz],
  ];
  const quads = [
    [0, 3, 2, 1], [4, 5, 6, 7], [0, 1, 5, 4],
    [1, 2, 6, 5], [2, 3, 7, 6], [3, 0, 4, 7],
  ];
  for (const q of quads) faces.push({ points: q.map((k) => p[k]), color });
}

function addStripe(faces, { z0, z1, radius, angle, width, color }) {
  const a0 = angle - width / 2;
  const a1 = angle + width / 2;
  const r = radius;
  faces.push({
    points: [
      [Math.cos(a0) * r, Math.sin(a0) * r, z0],
      [Math.cos(a1) * r, Math.sin(a1) * r, z0],
      [Math.cos(a1) * r, Math.sin(a1) * r, z1],
      [Math.cos(a0) * r, Math.sin(a0) * r, z1],
    ],
    color,
  });
}

const MESH_CACHE = new Map();

function meshFor(role) {
  const key = String(role || 'VEHICLE');
  if (MESH_CACHE.has(key)) return MESH_CACHE.get(key);
  const faces = [];
  const stripe = key === 'BOOSTER' ? '#ffb347' : '#ff4d6d';
  if (key === 'PAYLOAD') {
    addTube(faces, { z0: -0.36, z1: 0.36, r0: 0.3, r1: 0.3, sides: 8, color: '#d4a94a' });
    addTube(faces, { z0: 0.36, z1: 0.62, r0: 0.06, r1: 0.22, sides: 8, color: '#cfd8e3', capBottom: false });
    addBox(faces, { cx: 0.8, cy: 0, cz: 0, dx: 0.64, dy: 0.035, dz: 0.44, color: '#35d6ff' });
    addBox(faces, { cx: -0.8, cy: 0, cz: 0, dx: 0.64, dy: 0.035, dz: 0.44, color: '#35d6ff' });
  } else if (key === 'FAIRING') {
    addTube(faces, { z0: -0.86, z1: 0.24, r0: 0.27, r1: 0.27, sides: 6, startAngle: -Math.PI / 2, sweep: Math.PI, color: '#e6edf6' });
    addTube(faces, { z0: 0.24, z1: 0.98, r0: 0.27, r1: 0.012, sides: 6, startAngle: -Math.PI / 2, sweep: Math.PI, color: '#f1f5fb' });
    addStripe(faces, { z0: -0.7, z1: 0.2, radius: 0.276, angle: 0, width: 0.3, color: '#35d6ff' });
  } else if (key === 'STAGE 2') {
    addTube(faces, { z0: -1.0, z1: -0.55, r0: 0.25, r1: 0.1, sides: 10, color: '#2b3038' });
    addTube(faces, { z0: -0.55, z1: 0.56, r0: 0.2, r1: 0.2, sides: 10, color: '#e8eef7' });
    addTube(faces, { z0: 0.56, z1: 0.74, r0: 0.2, r1: 0.15, sides: 10, color: '#9aa6b6' });
    addStripe(faces, { z0: -0.48, z1: 0.5, radius: 0.204, angle: 0, width: 0.42, color: stripe });
    addStripe(faces, { z0: -0.1, z1: 0.34, radius: 0.204, angle: Math.PI / 2, width: 0.3, color: '#35d6ff' });
  } else if (key === 'STAGE 1' || key === 'BOOSTER') {
    addTube(faces, { z0: -0.98, z1: -0.76, r0: 0.19, r1: 0.19, sides: 10, color: '#20262e' });
    addTube(faces, { z0: -0.76, z1: 0.5, r0: 0.19, r1: 0.19, sides: 10, color: '#e8eef7' });
    addTube(faces, { z0: 0.5, z1: 0.86, r0: 0.19, r1: 0.19, sides: 10, color: '#151a21' });
    addTube(faces, { z0: 0.86, z1: 0.95, r0: 0.19, r1: 0.13, sides: 10, color: '#cfd8e3' });
    addBox(faces, { cx: 0.28, cy: 0, cz: 0.68, dx: 0.17, dy: 0.035, dz: 0.17, color: '#8d99a8' });
    addBox(faces, { cx: -0.28, cy: 0, cz: 0.68, dx: 0.17, dy: 0.035, dz: 0.17, color: '#8d99a8' });
    addStripe(faces, { z0: -0.68, z1: 0.46, radius: 0.194, angle: 0, width: 0.42, color: stripe });
    addStripe(faces, { z0: -0.3, z1: 0.2, radius: 0.194, angle: Math.PI / 2, width: 0.3, color: '#35d6ff' });
  } else {
    addTube(faces, { z0: -1.0, z1: -0.8, r0: 0.17, r1: 0.17, sides: 10, color: '#20262e' });
    addTube(faces, { z0: -0.8, z1: 0.05, r0: 0.17, r1: 0.17, sides: 10, color: '#e8eef7' });
    addTube(faces, { z0: 0.05, z1: 0.3, r0: 0.17, r1: 0.17, sides: 10, color: '#151a21' });
    addTube(faces, { z0: 0.3, z1: 0.5, r0: 0.17, r1: 0.17, sides: 10, color: '#edf2f8' });
    addTube(faces, { z0: 0.5, z1: 0.78, r0: 0.17, r1: 0.165, sides: 10, color: '#f2f6fb' });
    addTube(faces, { z0: 0.78, z1: 1.0, r0: 0.165, r1: 0.01, sides: 10, color: '#f2f6fb' });
    addStripe(faces, { z0: -0.72, z1: 0.78, radius: 0.174, angle: 0, width: 0.4, color: stripe });
    addStripe(faces, { z0: -0.25, z1: 0.45, radius: 0.174, angle: Math.PI / 2, width: 0.26, color: '#35d6ff' });
  }
  MESH_CACHE.set(key, faces);
  return faces;
}

const ROLE_LABEL = Object.freeze({
  'STAGE 1': 'S1',
  'STAGE 2': 'S2',
});

function roleBadge(role) {
  const key = String(role || 'VEHICLE');
  return ROLE_LABEL[key] ?? key;
}

function drawGlassSphere(ctx) {
  const cx = HALF;
  const cy = HALF;
  const R = SPHERE_R;
  const grad = typeof ctx.createRadialGradient === 'function'
    ? ctx.createRadialGradient(cx - 18, cy - 22, 4, cx, cy, R)
    : null;
  if (grad && typeof grad.addColorStop === 'function') {
    grad.addColorStop(0, 'rgba(110, 186, 235, 0.28)');
    grad.addColorStop(0.55, 'rgba(18, 42, 72, 0.42)');
    grad.addColorStop(1, 'rgba(3, 7, 16, 0.78)');
    ctx.fillStyle = grad;
  } else {
    ctx.fillStyle = 'rgba(8, 16, 30, 0.62)';
  }
  ctx.beginPath();
  ctx.arc(cx, cy, R, 0, TAU);
  ctx.fill();

  ctx.strokeStyle = 'rgba(168, 226, 255, 0.62)';
  ctx.lineWidth = 1.3;
  ctx.stroke();

  // Specular top-left highlight arc.
  ctx.beginPath();
  ctx.arc(cx, cy, R - 5, -2.7, -1.45);
  ctx.strokeStyle = 'rgba(255, 255, 255, 0.38)';
  ctx.lineWidth = 2.2;
  ctx.stroke();

  // Earth-local equator ring (tilted by the fixed view pitch/yaw).
  const eqR = R * 0.86;
  ctx.beginPath();
  for (let i = 0; i <= 64; i += 1) {
    const a = (i / 64) * TAU;
    const p = projectLocal([Math.cos(a), 0, Math.sin(a)], eqR);
    if (i === 0) ctx.moveTo(p.x, p.y);
    else ctx.lineTo(p.x, p.y);
  }
  ctx.strokeStyle = 'rgba(122, 206, 255, 0.42)';
  ctx.lineWidth = 1;
  ctx.stroke();

  // Faint meridian arcs.
  for (const phase of [0, Math.PI / 2]) {
    ctx.beginPath();
    for (let i = 0; i <= 48; i += 1) {
      const a = (i / 48) * TAU;
      const e = Math.sin(a) * Math.cos(phase);
      const u = Math.cos(a);
      const n = Math.sin(a) * Math.sin(phase);
      const p = projectLocal([e, u, n], eqR);
      if (i === 0) ctx.moveTo(p.x, p.y);
      else ctx.lineTo(p.x, p.y);
    }
    ctx.strokeStyle = 'rgba(122, 190, 235, 0.16)';
    ctx.lineWidth = 0.8;
    ctx.stroke();
  }

  // Zenith +U pole line.
  const top = projectLocal([0, 1, 0], eqR);
  const bottom = projectLocal([0, -1, 0], eqR);
  ctx.beginPath();
  ctx.moveTo(bottom.x, bottom.y);
  ctx.lineTo(top.x, top.y);
  ctx.strokeStyle = 'rgba(168, 226, 255, 0.24)';
  ctx.lineWidth = 0.8;
  if (typeof ctx.setLineDash === 'function') ctx.setLineDash([2, 2]);
  ctx.stroke();
  if (typeof ctx.setLineDash === 'function') ctx.setLineDash([]);
  ctx.fillStyle = 'rgba(190, 232, 255, 0.8)';
  ctx.font = '6px ui-monospace, monospace';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText('+U', top.x, Math.max(9, top.y - 4));

  // Cardinal ticks (E / W / N / S).
  const cardinals = [
    ['E', [1, 0, 0]],
    ['W', [-1, 0, 0]],
    ['N', [0, 0, 1]],
    ['S', [0, 0, -1]],
  ];
  for (const [label, dir] of cardinals) {
    const p = projectLocal(dir, eqR);
    ctx.beginPath();
    ctx.arc(p.x, p.y, 1.2, 0, TAU);
    ctx.fillStyle = 'rgba(160, 224, 255, 0.85)';
    ctx.fill();
    ctx.fillStyle = 'rgba(190, 224, 250, 0.66)';
    ctx.font = '6px ui-monospace, monospace';
    ctx.fillText(label, p.x, p.y - 5);
  }
}

function drawVelocityTick(ctx, tele) {
  const v = tele?.velLocalUnit;
  if (!v || v.length < 3) return;
  const ex = finiteOr(v[0], 0);
  const ey = finiteOr(v[1], 0);
  const ez = finiteOr(v[2], 0);
  const len = Math.hypot(ex, ey, ez);
  if (!(len > 0.01)) return;
  const unit = [ex / len, ey / len, ez / len];
  const tip = projectLocal(unit, SPHERE_R * 0.56);
  const base = { x: HALF, y: HALF };
  ctx.strokeStyle = 'rgba(255, 223, 92, 0.92)';
  ctx.lineWidth = 1.6;
  ctx.beginPath();
  ctx.moveTo(base.x, base.y);
  ctx.lineTo(tip.x, tip.y);
  ctx.stroke();

  const angle = Math.atan2(tip.y - base.y, tip.x - base.x);
  const head = 4;
  ctx.beginPath();
  ctx.moveTo(tip.x, tip.y);
  ctx.lineTo(tip.x - head * Math.cos(angle - 0.5), tip.y - head * Math.sin(angle - 0.5));
  ctx.lineTo(tip.x - head * Math.cos(angle + 0.5), tip.y - head * Math.sin(angle + 0.5));
  ctx.closePath();
  ctx.fillStyle = 'rgba(255, 223, 92, 0.95)';
  ctx.fill();

  ctx.fillStyle = 'rgba(255, 232, 140, 0.9)';
  ctx.font = '6px ui-monospace, monospace';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText('v', tip.x + Math.cos(angle) * 6, tip.y + Math.sin(angle) * 6);
}

function drawPlume(ctx, axes, throttle, scale) {
  if (!(throttle > 0.02)) return;
  const baseZ = -0.98;
  const tipZ = -1.02 - throttle * 0.85;
  const basePts = [];
  for (let i = 0; i < 6; i += 1) {
    const a = (i / 6) * TAU;
    basePts.push(projectLocal(bodyToLocal(axes, Math.cos(a) * 0.15, Math.sin(a) * 0.15, baseZ), scale));
  }
  const tip = projectLocal(bodyToLocal(axes, 0, 0, tipZ), scale);
  ctx.save?.();
  for (let i = 0; i < basePts.length; i += 1) {
    const p0 = basePts[i];
    const p1 = basePts[(i + 1) % basePts.length];
    const grad = typeof ctx.createLinearGradient === 'function'
      ? ctx.createLinearGradient((p0.x + p1.x) / 2, (p0.y + p1.y) / 2, tip.x, tip.y)
      : null;
    if (grad && typeof grad.addColorStop === 'function') {
      grad.addColorStop(0, `rgba(255, 205, 110, ${0.35 + 0.5 * throttle})`);
      grad.addColorStop(0.5, `rgba(255, 146, 64, ${0.22 + 0.35 * throttle})`);
      grad.addColorStop(1, 'rgba(255, 100, 40, 0)');
      ctx.fillStyle = grad;
    } else {
      ctx.fillStyle = `rgba(255, 170, 80, ${0.22 + 0.3 * throttle})`;
    }
    ctx.beginPath();
    ctx.moveTo(p0.x, p0.y);
    ctx.lineTo(p1.x, p1.y);
    ctx.lineTo(tip.x, tip.y);
    ctx.closePath();
    ctx.fill();
  }
  ctx.restore?.();
}

function drawVehicle(ctx, axes, role, scale) {
  const faces = meshFor(role);
  const light = [-0.45, 0.65, 0.75];
  const lightLen = Math.hypot(light[0], light[1], light[2]) || 1;
  const lx = light[0] / lightLen;
  const ly = light[1] / lightLen;
  const lz = light[2] / lightLen;
  const drawList = [];

  for (const face of faces) {
    const viewPts = face.points.map((pt) => localToView(bodyToLocal(axes, pt[0], pt[1], pt[2])));
    if (viewPts.length < 3) continue;
    let depth = 0;
    for (const v of viewPts) depth += v[2];
    depth /= viewPts.length;
    const a = viewPts[0];
    const b = viewPts[1];
    const c = viewPts[2];
    const ux = b[0] - a[0];
    const uy = b[1] - a[1];
    const uz = b[2] - a[2];
    const vx = c[0] - a[0];
    const vy = c[1] - a[1];
    const vz = c[2] - a[2];
    let nx = uy * vz - uz * vy;
    let ny = uz * vx - ux * vz;
    let nz = ux * vy - uy * vx;
    const nLen = Math.hypot(nx, ny, nz) || 1;
    nx /= nLen;
    ny /= nLen;
    nz /= nLen;
    const lambert = clamp(nx * lx + ny * ly + nz * lz, 0, 1);
    const factor = 0.5 + 0.58 * lambert;
    drawList.push({ viewPts, depth, color: shaded(face.color, factor) });
  }

  drawList.sort((a, b) => a.depth - b.depth);
  for (const item of drawList) {
    ctx.beginPath();
    item.viewPts.forEach((v, index) => {
      const x = HALF + v[0] * scale;
      const y = HALF - v[1] * scale;
      if (index === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    });
    ctx.closePath();
    ctx.fillStyle = item.color;
    ctx.fill();
    ctx.strokeStyle = 'rgba(8, 14, 24, 0.35)';
    ctx.lineWidth = 0.4;
    ctx.stroke();
  }
}

function drawBadges(ctx, tele) {
  // Top role badge.
  const role = roleBadge(tele?.role);
  ctx.font = 'bold 6.5px ui-monospace, monospace';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  const topW = Math.max(30, role.length * 4.2 + 10);
  roundRectPath(ctx, HALF - topW / 2, 3, topW, 11, 5.5);
  ctx.fillStyle = 'rgba(4, 10, 20, 0.72)';
  ctx.fill();
  ctx.strokeStyle = 'rgba(122, 206, 255, 0.35)';
  ctx.lineWidth = 0.8;
  ctx.stroke();
  ctx.fillStyle = 'rgba(140, 226, 255, 0.95)';
  ctx.fillText(role, HALF, 8.6);

  // Bottom attitude readout.
  const tilt = finiteOr(tele?.tiltFromVerticalDeg, 0);
  const roll = finiteOr(tele?.rollDeg, 0);
  const text = `θ ${tilt.toFixed(1)}° · φ ${Math.round(roll)}°`;
  ctx.font = '6.5px ui-monospace, monospace';
  const bottomW = 74;
  roundRectPath(ctx, HALF - bottomW / 2, SIZE - 15, bottomW, 11, 5.5);
  ctx.fillStyle = 'rgba(4, 10, 20, 0.72)';
  ctx.fill();
  ctx.fillStyle = 'rgba(207, 232, 250, 0.92)';
  ctx.fillText(text, HALF, SIZE - 9.4);
}

/**
 * Render the SpaceX-style mini 3D attitude sphere for the controlled body.
 * @param {HTMLCanvasElement|object|null} canvas
 * @param {object|null} tele  `controller.getExtendedTelemetry()` result
 * @returns {boolean} true when a real 2D context was painted
 */
export function renderAttitudeSphere(canvas, tele) {
  const ctx = ensureContext(canvas);
  if (!ctx) return false;
  const axes = axesOf(tele);
  const role = String(tele?.role || 'VEHICLE');
  const scale = SPHERE_R * 0.42;

  drawGlassSphere(ctx);
  drawVelocityTick(ctx, tele);
  drawPlume(ctx, axes, clamp(finiteOr(tele?.throttleAvg, 0), 0, 1), scale);
  drawVehicle(ctx, axes, role, scale);
  drawBadges(ctx, tele);
  return true;
}

/* ─────────────────────────────────────────────────────────── engine basal view ── */

function drawNoEngines(ctx, basal) {
  ctx.beginPath();
  ctx.arc(HALF, HALF, SPHERE_R * 0.92, 0, TAU);
  ctx.fillStyle = 'rgba(8, 14, 26, 0.72)';
  ctx.fill();
  ctx.strokeStyle = 'rgba(255, 255, 255, 0.2)';
  ctx.lineWidth = 1.2;
  ctx.stroke();

  ctx.fillStyle = 'rgba(240, 246, 252, 0.86)';
  ctx.font = 'bold 7px ui-monospace, monospace';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText('NO ENGINES', HALF, HALF - 4);
  ctx.fillStyle = 'rgba(255, 255, 255, 0.5)';
  ctx.font = '6px ui-monospace, monospace';
  ctx.fillText(roleBadge(basal?.role), HALF, HALF + 8);
}

/**
 * Render the exact `Guided Mission Pro` (`gmp.js` `drawEng()`) engine basal view: a pure-white
 * 270° outer thrust arc with an exact 90° open bottom cut, a subtle inner housing ring and
 * per-engine circles that are hollow when off and pure white when firing. Zero yellow/orange/cyan.
 * @param {HTMLCanvasElement|object|null} canvas
 * @param {object|null} basal  `controller.getEngineBasalSnapshot()` result
 * @returns {boolean} true when a real 2D context was painted
 */
export function renderEngineBasalView(canvas, basal) {
  const ctx = ensureContext(canvas);
  if (!ctx) return false;

  const cx = HALF;
  const cy = HALF;
  const outerR = 48;
  const totalCount = finiteOr(basal?.totalCount, 0);
  const engines = Array.isArray(basal?.engines) ? basal.engines : [];

  // Dark backing disc for contrast over the 3D canvas.
  ctx.beginPath();
  ctx.arc(cx, cy, SPHERE_R * 0.94, 0, TAU);
  ctx.fillStyle = 'rgba(8, 14, 26, 0.66)';
  ctx.fill();

  if (totalCount === 0 || engines.length === 0) {
    drawNoEngines(ctx, basal);
    return true;
  }

  // Exact gmp.js geometry: 270° clockwise sweep starting bottom-left (135°) and ending
  // bottom-right (45°), leaving an exact 90° open cut at the bottom.
  const ARC_START = Math.PI * 0.75;
  const ARC_SWEEP = Math.PI * 1.5;
  const ARC_END = ARC_START + ARC_SWEEP;
  const ratio = clamp(finiteOr(basal?.outerArcRatio, 0), 0, 1);

  // Outer arc track.
  ctx.beginPath();
  ctx.arc(cx, cy, outerR, ARC_START, ARC_END);
  ctx.strokeStyle = 'rgba(255, 255, 255, 0.16)';
  ctx.lineWidth = 3;
  ctx.lineCap = 'round';
  ctx.stroke();

  // Active ignited-thrust fill: pure crisp white with a subtle white glow.
  if (ratio > 0.01) {
    ctx.save?.();
    ctx.shadowBlur = 6;
    ctx.shadowColor = 'rgba(255, 255, 255, 0.45)';
    ctx.beginPath();
    ctx.arc(cx, cy, outerR, ARC_START, ARC_START + ARC_SWEEP * ratio);
    ctx.strokeStyle = '#ffffff';
    ctx.lineWidth = 3;
    ctx.lineCap = 'round';
    ctx.stroke();
    ctx.restore?.();
  }
  ctx.lineCap = 'butt';

  // Subtle inner engine-bay housing ring.
  const innerR = outerR - 7.5;
  ctx.beginPath();
  ctx.arc(cx, cy, innerR, 0, TAU);
  ctx.fillStyle = 'rgba(255, 255, 255, 0.04)';
  ctx.fill();
  ctx.strokeStyle = 'rgba(255, 255, 255, 0.20)';
  ctx.lineWidth = 1;
  ctx.stroke();

  // Engine layout scaled inside innerR * 0.70.
  const radiusFactor = totalCount === 1 ? 0.22 : (totalCount <= 9 ? 0.115 : 0.062);
  const engineRadius = Math.max(1, innerR * radiusFactor);
  const spread = (innerR * 0.70) / 0.82;

  for (const engine of engines) {
    const nx = clamp(finiteOr(engine?.nx, 0), -0.82, 0.82);
    const ny = clamp(finiteOr(engine?.ny, 0), -0.82, 0.82);
    const x = cx + nx * spread;
    const y = cy - ny * spread;
    const a = clamp(finiteOr(engine?.brightness, 0), 0, 1);

    if (a > 0.02) {
      const glowR = engineRadius * 2.2;
      const glow = typeof ctx.createRadialGradient === 'function'
        ? ctx.createRadialGradient(x, y, 0, x, y, glowR)
        : null;
      if (glow && typeof glow.addColorStop === 'function') {
        glow.addColorStop(0, `rgba(255, 255, 255, ${0.50 * a})`);
        glow.addColorStop(1, 'rgba(255, 255, 255, 0)');
        ctx.fillStyle = glow;
        ctx.beginPath();
        ctx.arc(x, y, glowR, 0, TAU);
        ctx.fill();
      }
    }

    ctx.beginPath();
    ctx.arc(x, y, engineRadius, 0, TAU);
    ctx.fillStyle = `rgba(255, 255, 255, ${a > 0.02 ? 0.15 + 0.85 * a : 0})`;
    ctx.fill();
    ctx.strokeStyle = `rgba(255, 255, 255, ${0.25 + 0.65 * a})`;
    ctx.lineWidth = 1.1;
    ctx.stroke();
  }

  // Readout centered inside the 90° open bottom gap.
  const ignitedCount = finiteOr(basal?.ignitedCount, 0);
  const readout = `${ignitedCount}/${totalCount} · ${Math.round(ratio * 100)}%`;
  ctx.fillStyle = 'rgba(240, 246, 252, 0.90)';
  ctx.font = '6.5px ui-monospace, monospace';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(readout, cx, cy + innerR * 0.62);
  return true;
}

export default { renderAttitudeSphere, renderEngineBasalView };
