// Starbase hardware: Raptor engines, booster aft ring, chine ribs, catch arms and tower dressing.
// THREE is injected; dimensions are visual estimates from pad photographs.
import { raoRadius } from './nozzle-profile.js';

const TAU = Math.PI * 2;

// Collects many straight members into one mesh per material and name (one draw call each).
function beamBatch(THREE, parent, geometries, shadows) {
  const bins = new Map();
  const beam = (a, b, t, material, name, t2 = t) => {
    const d = [b[0] - a[0], b[1] - a[1], b[2] - a[2]];
    const len = Math.hypot(...d);
    if (len < 1e-4) return;
    const u = d.map((v) => v / len);
    const ref = Math.abs(u[1]) > 0.95 ? [1, 0, 0] : [0, 1, 0];
    const cross = (p, q) => [p[1] * q[2] - p[2] * q[1], p[2] * q[0] - p[0] * q[2], p[0] * q[1] - p[1] * q[0]];
    let v = cross(u, ref);
    const vl = Math.hypot(...v);
    v = v.map((c) => c / vl);
    const w = cross(u, v);
    const corner = (p, i, j) => p.map((c, k) => c + (v[k] * i * t) / 2 + (w[k] * j * t2) / 2);
    const q = [[-1, -1], [1, -1], [1, 1], [-1, 1]];
    const lo = q.map(([i, j]) => corner(a, i, j));
    const hi = q.map(([i, j]) => corner(b, i, j));
    const key = `${name}|${material.uuid ?? material.id ?? ''}`;
    let bin = bins.get(key);
    if (!bin) bins.set(key, (bin = []));
    let list = bin.find((e) => e.material === material);
    if (!list) bin.push((list = { material, name, verts: [] }));
    const quad = (p0, p1, p2, p3) => { for (const p of [p0, p1, p2, p0, p2, p3]) list.verts.push(...p); };
    for (let k = 0; k < 4; k += 1) quad(lo[k], lo[(k + 1) % 4], hi[(k + 1) % 4], hi[k]);
    quad(lo[3], lo[2], lo[1], lo[0]);
    quad(hi[0], hi[1], hi[2], hi[3]);
  };
  const flush = () => {
    for (const bin of bins.values()) {
      for (const { material, name, verts } of bin) {
        const geometry = new THREE.BufferGeometry();
        geometry.setAttribute('position', new THREE.Float32BufferAttribute(verts, 3));
        if (typeof geometry.computeVertexNormals === 'function') geometry.computeVertexNormals();
        geometries.push(geometry);
        const mesh = new THREE.Mesh(geometry, material);
        mesh.name = name;
        mesh.castShadow = shadows;
        mesh.receiveShadow = shadows;
        parent.add(mesh);
      }
    }
    bins.clear();
  };
  return { beam, flush };
}

// Raptor engines with shared geometry. (x, z) is the axis, exitY the nozzle exit plane.
export function createRaptorKit({ THREE, geometries, materials }) {
  const cache = new Map();
  const shared = (key, make) => {
    if (!cache.has(key)) { const g = make(); cache.set(key, g); geometries.push(g); }
    return cache.get(key);
  };
  const lathe = (key, pts) => shared(key, () => new THREE.LatheGeometry(pts.map(([r, y]) => new THREE.Vector2(r, y)), 32));
  const can = (rt, rb, h, seg = 16) => shared(`can:${rt}:${rb}:${h}`, () => new THREE.CylinderGeometry(rt, rb, h, seg));
  return function raptor(parent, x, exitY, z, { exitR, length, powerhead, name, cavityName }) {
    const throatR = exitR * (name.includes('vac') ? 0.17 : 0.3);
    const profile = (inset) => Array.from({ length: 21 }, (_, i) => {
      const y = (length * i) / 20;
      return [raoRadius(throatR, exitR, length, length - y) - inset, y];
    });
    const put = (geometry, material, px, py, pz, meshName) => {
      const mesh = new THREE.Mesh(geometry, material);
      mesh.position.set(px, py, pz);
      mesh.name = meshName;
      parent.add(mesh);
      return mesh;
    };
    const key = `${exitR}:${length}`;
    put(lathe(`out:${key}`, profile(0)), materials.bell, x, exitY, z, name);
    put(lathe(`in:${key}`, profile(exitR * 0.05).reverse()), materials.inner, x, exitY, z, cavityName);
    put(lathe(`lip:${key}`, [[exitR, 0], [exitR * 0.95, 0]]), materials.lip, x, exitY, z, 'raptor-exit-lip');
    const top = exitY + length;
    put(can(throatR * 1.5, throatR * 1.02, powerhead * 0.5), materials.pipe, x, top + powerhead * 0.25, z, 'raptor-chamber');
    put(can(throatR * 1.75, throatR * 1.75, powerhead * 0.12), materials.collar, x, top + powerhead * 0.56, z, 'raptor-gimbal-collar');
    put(can(throatR * 0.9, throatR * 1.3, powerhead * 0.38), materials.pipe, x, top + powerhead * 0.81, z, 'raptor-powerhead');
    const radial = Math.atan2(z, x);
    for (const off of [-1.25, 1.25]) { // turbopumps flanking the chamber, tangential to the cluster
      const px = x + Math.cos(radial + off) * throatR * 1.75;
      const pz = z + Math.sin(radial + off) * throatR * 1.75;
      put(can(throatR * 0.55, throatR * 0.55, powerhead * 0.7, 10), materials.pipe, px, top + powerhead * 0.38, pz, 'raptor-turbopump');
    }
  };
}

// Super Heavy aft ring: avionics boxes, pale band and two plumbing runs above the engine crown.
export function addAftRing({ THREE, parent, geometries, materials, y, radius }) {
  const batch = beamBatch(THREE, parent, geometries, false);
  const at = (a, r, h) => [Math.cos(a) * r, h, Math.sin(a) * r];
  for (let k = 0; k < 56; k += 1) {
    const a = (TAU * k) / 56;
    batch.beam(at(a, radius + 0.1, y + 0.72), at(a, radius + 0.1, y + 1.08), 0.22, materials.box, 'aft-avionics-box');
  }
  for (const [h, r, t, material] of [[y + 0.62, radius + 0.17, 0.09, materials.pipe], [y + 1.18, radius + 0.17, 0.09, materials.pipe], [y + 0.32, radius + 0.06, 0.34, materials.band], [y + 0.05, radius + 0.13, 0.08, materials.collar]]) {
    for (let k = 0; k < 64; k += 1) batch.beam(at((TAU * k) / 64, r, h), at((TAU * (k + 1)) / 64, r, h), t, material, 'aft-plumbing-ring');
  }
  batch.flush();
}

// Booster chine: true 2-sided triangular wedge cross-section (two flat angled flanks meeting
// at an outward radial ridge — zero flat outer third wall) seated flush into the cylindrical
// hull with planar flank UVs so horizontal corrugated ribs align seamlessly across the ridge.
// Top is a symmetric steeply slanted dark triangular cap with a crisp rectangular vent cutout
// and lower louvered slit; footH = 0 seats the chine flush down onto the aft collar.
export function chineGeometry({ THREE, radius, depth, halfWidth, height, noseH, footH = 0 }) {
  const hw = halfWidth;
  const hx = Math.sqrt(Math.max(0, radius * radius - hw * hw)) - radius - 0.06;
  const ridgeTop = height - noseH;
  const L0 = [hx, 0, -hw];
  const R0 = [hx, 0, hw];
  const A0 = [depth, footH, 0];
  const L1 = [hx, height, -hw];
  const R1 = [hx, height, hw];
  const A1 = [depth, ridgeTop, 0];

  // Build BufferGeometry from triangles with explicit per-vertex UVs: each entry is [point, u, v].
  const buildUv = (tris) => {
    const verts = [];
    const uvs = [];
    for (const tri of tris) {
      for (const [p, u, v] of tri) {
        verts.push(p[0], p[1], p[2]);
        uvs.push(u, v);
      }
    }
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.Float32BufferAttribute(verts, 3));
    geometry.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
    if (typeof geometry.computeVertexNormals === 'function') geometry.computeVertexNormals();
    return geometry;
  };

  // Planar flank UVs: u = 0 at hull join (L or R), u = 1 at outer ridge (A), v = y in metres.
  const body = buildUv([
    // Left angled flank (L -> A, outward +X / -Z).
    [[L0, 0, L0[1]], [L1, 0, L1[1]], [A1, 1, A1[1]]],
    [[L0, 0, L0[1]], [A1, 1, A1[1]], [A0, 1, A0[1]]],
    // Right angled flank (A -> R, outward +X / +Z).
    [[R0, 0, R0[1]], [A0, 1, A0[1]], [A1, 1, A1[1]]],
    [[R0, 0, R0[1]], [A1, 1, A1[1]], [R1, 0, R1[1]]],
    // Back closure buried inside the booster cylinder (zero gap).
    [[L0, 0, L0[1]], [R0, 0, R0[1]], [R1, 0, R1[1]]],
    [[L0, 0, L0[1]], [R1, 0, R1[1]], [L1, 0, L1[1]]],
    // Flush bottom closure.
    [[L0, 0, 0], [A0, 1, 0], [R0, 0, 0]],
  ]);

  const cap = buildUv([
    [[L1, 0, 0], [R1, 1, 0], [A1, 0.5, 1]],
  ]);

  // Unit outward normal of the slanted triangular cap (L1, R1, A1).
  const e1 = [R1[0] - L1[0], R1[1] - L1[1], R1[2] - L1[2]];
  const e2 = [A1[0] - L1[0], A1[1] - L1[1], A1[2] - L1[2]];
  const n = [
    e1[1] * e2[2] - e1[2] * e2[1],
    e1[2] * e2[0] - e1[0] * e2[2],
    e1[0] * e2[1] - e1[1] * e2[0],
  ];
  const nl = Math.hypot(...n) || 1;
  const off = n.map((c) => (c / nl) * 0.026);
  const M = [hx, height, 0];
  const capRect = (v0, v1, wFrac) => {
    const pt = (v, zf) => [
      M[0] + (A1[0] - M[0]) * v + off[0],
      M[1] + (A1[1] - M[1]) * v + off[1],
      zf * hw + off[2],
    ];
    const p00 = pt(v0, -wFrac);
    const p01 = pt(v0, wFrac);
    const p11 = pt(v1, wFrac);
    const p10 = pt(v1, -wFrac);
    return [
      [[p00, 0, 0], [p01, 1, 0], [p11, 1, 1]],
      [[p00, 0, 0], [p11, 1, 1], [p10, 0, 1]],
    ];
  };
  // Upper dark rectangular vent opening + smaller lower louvered slit on the slanted cap.
  const vent = buildUv([
    ...capRect(0.16, 0.48, 0.24),
    ...capRect(0.58, 0.67, 0.16),
  ]);
  return { body, cap, vent };
}

// Chine corrugated steel albedo: 1.83 m per repeat (matches one 304L barrel ring) with 8 crisp
// pressed horizontal ribs, riveted joint band, hull-seam shadow (u=0) and outer ridge edge (u=1).
export const createCorrugation = (THREE) => paint(THREE, 256, 512, (ctx, w, h) => {
  ctx.fillStyle = '#adb6c1';
  ctx.fillRect(0, 0, w, h);
  // Subtle vertical metal grain.
  for (let x = 0; x < w; x += 6) {
    ctx.fillStyle = x % 12 === 0 ? 'rgba(255,255,255,0.05)' : 'rgba(42,48,56,0.05)';
    ctx.fillRect(x, 0, 3, h);
  }
  // 8 pressed horizontal ribs across the full flank (between joint bands).
  const ribTop = 34;
  const ribSpan = h - ribTop - 10;
  const ribCount = 8;
  const pitch = ribSpan / ribCount;
  for (let i = 0; i < ribCount; i += 1) {
    const y = Math.round(ribTop + i * pitch);
    ctx.fillStyle = '#dde3eb';
    ctx.fillRect(10, y, w - 18, 9);
    ctx.fillStyle = '#c2cbd6';
    ctx.fillRect(10, y + 9, w - 18, 12);
    ctx.fillStyle = '#5c6572';
    ctx.fillRect(10, y + 21, w - 18, 11);
    ctx.fillStyle = '#8b94a0';
    ctx.fillRect(10, y + 32, w - 18, 5);
  }
  // Horizontal riveted panel joint seam at top of each ring.
  ctx.fillStyle = '#8d96a3';
  ctx.fillRect(0, 0, w, 26);
  ctx.fillStyle = '#4c5460';
  ctx.fillRect(0, 0, w, 3);
  ctx.fillRect(0, 25, w, 2);
  ctx.fillStyle = '#474f5a';
  for (let x = 10; x < w - 6; x += 18) {
    ctx.fillRect(x, 6, 4, 4);
    ctx.fillRect(x, 16, 4, 4);
  }
  // Hull weld margin on left (u = 0) and crisp vertical fold highlight on outer ridge (u = 1).
  const hullGrad = ctx.createLinearGradient(0, 0, 18, 0);
  hullGrad.addColorStop(0, 'rgba(38,44,54,0.48)');
  hullGrad.addColorStop(1, 'rgba(38,44,54,0)');
  ctx.fillStyle = hullGrad;
  ctx.fillRect(0, 0, 18, h);
  const ridgeGrad = ctx.createLinearGradient(w - 16, 0, w, 0);
  ridgeGrad.addColorStop(0, 'rgba(255,255,255,0)');
  ridgeGrad.addColorStop(0.65, 'rgba(240,245,252,0.42)');
  ridgeGrad.addColorStop(1, 'rgba(72,80,92,0.55)');
  ctx.fillStyle = ridgeGrad;
  ctx.fillRect(w - 16, 0, 16, h);
}, { repeat: [1, 1 / 1.83] });

// Matching high-contrast grayscale heightmap for crisp 3D normal-bump rib shading.
export const createCorrugationBump = (THREE) => paint(THREE, 256, 512, (ctx, w, h) => {
  ctx.fillStyle = '#787878';
  ctx.fillRect(0, 0, w, h);
  const ribTop = 34;
  const ribSpan = h - ribTop - 10;
  const ribCount = 8;
  const pitch = ribSpan / ribCount;
  for (let i = 0; i < ribCount; i += 1) {
    const y = Math.round(ribTop + i * pitch);
    const g = ctx.createLinearGradient(0, y, 0, y + 34);
    g.addColorStop(0, '#888888');
    g.addColorStop(0.25, '#f2f2f2');
    g.addColorStop(0.58, '#e0e0e0');
    g.addColorStop(0.76, '#242424');
    g.addColorStop(1, '#787878');
    ctx.fillStyle = g;
    ctx.fillRect(10, y, w - 18, 34);
  }
  ctx.fillStyle = '#505050';
  ctx.fillRect(0, 0, w, 26);
  ctx.fillStyle = '#1e1e1e';
  ctx.fillRect(0, 0, w, 3);
  ctx.fillRect(0, 25, w, 2);
}, { srgb: false, repeat: [1, 1 / 1.83] });

// One pair of catch arms: flat top chords, deep belly near the carriage, shallow tip.
export function addCatchArms({ THREE, parent, geometries, materials, hingeX, endX, rootZ, tipZ, topY, carriageX, carriageBottomY, rootDepth, halfW = 0.86 }) {
  const batch = beamBatch(THREE, parent, geometries, true);
  const stations = [0, 0.2, 0.4, 0.6, 0.8, 1];
  const depthAt = (t) => rootDepth * (t < 0.4 ? 1 - (t / 0.4) * 0.62 : 0.38 - ((t - 0.4) / 0.6) * 0.17);
  for (const side of [-1, 1]) {
    const node = (t, w, low) => [hingeX + (endX - hingeX) * t, topY - (low ? depthAt(t) : 0), side * rootZ + side * (tipZ - rootZ) * t + w * halfW];
    for (let i = 0; i < stations.length; i += 1) {
      const t = stations[i];
      for (const w of [-1, 1]) {
        batch.beam(node(t, w, false), node(t, w, true), 0.34, materials.chord, 'chopstick-post');
        for (const low of [false, true]) batch.beam(node(t, w * 1.12, low), node(t, w * 0.88, low), 0.5, materials.web, 'chopstick-gusset');
        const rail = node(t, w, false);
        batch.beam(rail, [rail[0], rail[1] + 1.0, rail[2]], 0.06, materials.rail, 'chopstick-handrail');
      }
      for (const low of [false, true]) batch.beam(node(t, -1, low), node(t, 1, low), 0.17, materials.web, 'chopstick-transverse');
      if (i === stations.length - 1) break;
      const u = stations[i + 1];
      for (const w of [-1, 1]) {
        for (const low of [false, true]) batch.beam(node(t, w, low), node(u, w, low), 0.56, materials.chord, 'chopstick-chord');
        batch.beam(node(t, w, i % 2 === 0), node(u, w, i % 2 !== 0), 0.4, materials.web, 'chopstick-lattice-web');
        const a = node(t, w, false);
        const b = node(u, w, false);
        batch.beam([a[0], a[1] + 1.0, a[2]], [b[0], b[1] + 1.0, b[2]], 0.05, materials.rail, 'chopstick-handrail');
      }
      for (const low of [false, true]) batch.beam(node(t, i % 2 ? 1 : -1, low), node(u, i % 2 ? -1 : 1, low), 0.15, materials.web, 'chopstick-lattice-web');
    }
    // Long raking struts from the carriage foot up to the belly of each arm.
    for (const w of [-1, 1]) {
      const foot = [carriageX, carriageBottomY, side * (rootZ - 0.7) + w * halfW];
      batch.beam(foot, node(0.4, w, true), 0.56, materials.chord, 'chopstick-stabilizer-strut');
      batch.beam(foot, node(0, w, true), 0.36, materials.chord, 'chopstick-stabilizer-strut');
    }
  }
  batch.flush();
}

// Galleries, gussets, internal stairs, service pipes, side cladding and roof rails for the tower.
export function addTowerDetail({ THREE, parent, geometries, materials, x, half, baseY, topY, levels, roofY }) {
  const batch = beamBatch(THREE, parent, geometries, false);
  const step = (topY - baseY) / levels;
  const railing = (corners, y, name) => {
    for (let c = 0; c < 4; c += 1) {
      const a = corners[c];
      const b = corners[(c + 1) % 4];
      for (const h of [0.6, 1.15]) batch.beam([a[0], y + h, a[1]], [b[0], y + h, b[1]], 0.07, materials.rail, name);
      for (let i = 0; i < 8; i += 1) {
        const px = a[0] + ((b[0] - a[0]) * i) / 8;
        const pz = a[1] + ((b[1] - a[1]) * i) / 8;
        batch.beam([px, y, pz], [px, y + 1.15, pz], 0.07, materials.rail, name);
      }
    }
  };
  const square = (s) => [[x - s, -s], [x + s, -s], [x + s, s], [x - s, s]];
  for (let level = 0; level <= levels; level += 1) {
    const y = baseY + level * step;
    for (const [cx, cz] of square(half)) batch.beam([cx, y - 0.55, cz], [cx, y + 0.55, cz], 1.46, materials.frame, 'tower-gusset');
    if (level % 4 === 2) {
      for (const s of [-1, 1]) {
        batch.beam([x - half - 1.6, y, s * (half + 0.95)], [x + half + 1.6, y, s * (half + 0.95)], 1.3, materials.dark, 'tower-gallery', 0.18);
        batch.beam([x + s * (half + 0.95), y, -half - 0.4], [x + s * (half + 0.95), y, half + 0.4], 1.3, materials.dark, 'tower-gallery', 0.18);
      }
      railing(square(half + 1.6), y, 'tower-gallery-rail');
    }
    if (level === levels) break;
    const dir = level % 2 ? 1 : -1;
    for (const off of [-0.5, 0.5]) batch.beam([x - dir * (half - 1), y, off + dir], [x + dir * (half - 1), y + step, off + dir], 0.14, materials.dark, 'tower-stair-flight');
    batch.beam([x - half + 0.5, y, dir], [x + half - 0.5, y, dir], 1.4, materials.dark, 'tower-stair-landing', 0.12);
  }
  for (const [dx, r] of [[-2.2, 0.34], [-1.2, 0.22], [1.6, 0.28]]) batch.beam([x + dx, baseY, -half - 0.45], [x + dx, topY, -half - 0.45], r, materials.rail, 'tower-service-pipe');
  // Flat panel cladding on the +Z face, lower part of the tower.
  const clad = Math.round(levels * 0.55);
  for (let level = 0; level < clad; level += 1) {
    for (let k = 0; k < 3; k += 1) {
      const px = x - half + 0.7 + (k + 0.5) * ((half * 2 - 1.4) / 3);
      batch.beam([px, baseY + level * step + 0.12, half + 0.32], [px, baseY + (level + 1) * step - 0.12, half + 0.32], 0.12, (level + k) % 3 ? materials.panel : materials.panelAlt, 'tower-cladding', (half * 2 - 1.4) / 3 - 0.08);
    }
  }
  railing(square(5.6), roofY, 'tower-roof-rail');
  // Hoist falls and hook block under the forward overhang.
  const hookX = x + half + 2.7;
  for (const z of [-0.3, 0.3]) batch.beam([hookX, topY - 16, z], [hookX, topY, z], 0.08, materials.dark, 'tower-hoist-fall');
  batch.beam([hookX, topY - 17.6, 0], [hookX, topY - 16, 0], 0.9, materials.dark, 'tower-hook-block');
  batch.flush();
}

// Truncated block: bottom and top rectangles given as [x0, x1, halfZ] or [x0, x1, z0, z1].
export function slopedBlock({ THREE, parent, geometries, material, name, y0, y1, bottom, top }) {
  const ring = ([a, b, c, d = -c], y) => {
    const [x0, x1, z0, z1] = [Math.min(a, b), Math.max(a, b), Math.min(c, d), Math.max(c, d)];
    return [[x0, y, z0], [x1, y, z0], [x1, y, z1], [x0, y, z1]];
  };
  const lo = ring(bottom, y0);
  const hi = ring(top, y1);
  const verts = [];
  const quad = (a, b, c, d) => { for (const p of [a, b, c, a, c, d]) verts.push(...p); };
  for (let k = 0; k < 4; k += 1) quad(lo[(k + 1) % 4], lo[k], hi[k], hi[(k + 1) % 4]);
  quad(hi[3], hi[2], hi[1], hi[0]);
  quad(lo[0], lo[1], lo[2], lo[3]);
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(verts, 3));
  if (typeof geometry.computeVertexNormals === 'function') geometry.computeVertexNormals();
  geometries.push(geometry);
  const mesh = new THREE.Mesh(geometry, material);
  mesh.name = name;
  mesh.castShadow = true;
  mesh.receiveShadow = true;
  parent.add(mesh);
  return mesh;
}

// One truncated pyramid split by the flame trench, with lintels under the table, stepped vents and QD hoods.
export function addPyramidMount({ THREE, parent, geometries, materials }) {
  const block = (name, material, y0, y1, bottom, top) => slopedBlock({ THREE, parent, geometries, material, name, y0, y1, bottom, top });
  const H = 19.4;
  const zAt = (y) => 19 - (11.6 * y) / H;
  const xAt = (y) => 15.2 - (5.8 * y) / H;
  for (const s of [-1, 1]) {
    block(s > 0 ? 'olm-blast-buttress' : 'olm-arch-pier', materials.shell, 0, H, [s * 6.6, s * 15.2, 19], [s * 4.6, s * 9.4, 7.4]);
    // Front and back lintels closing the pyramid above the trench mouth.
    block('olm-bridge-deck', materials.shell, 12.6, H, [-5.6, 5.6, s * 4.8, s * zAt(12.6)], [-4.6, 4.6, s * 4.8, s * 7.4]);
    for (const [y, z] of [[2.2, -6], [2.2, 4], [7.4, -1], [12.4, -3]]) {
      block('olm-vent-hood', materials.hood, y, y + 2.3, [s * (xAt(y) - 1.4), s * (xAt(y) + 1), z - 1.3, z + 1.3], [s * (xAt(y + 2.3) - 1), s * (xAt(y + 2.3) + 0.15), z - 1, z + 1]);
    }
    // Raised ridges along the four sloped edges.
    for (const f of [-1, 1]) {
      block('olm-ridge', materials.hood, 0, H, [s * 14.2, s * 15.5, f * 17.9, f * 19.3], [s * 8.6, s * 9.7, f * 6.6, f * 7.7]);
    }
  }
  slopedBlock({ THREE, parent, geometries, material: materials.trench, name: 'olm-trench-back', y0: 0, y1: 14, bottom: [-6.8, 6.8, 0.4], top: [-5.2, 5.2, 0.4] });
  block('olm-booster-qd-hood', materials.hood, H, 23.4, [5.2, 9.2, -3.4, 3.4], [5.2, 7.4, -2.6, 2.6]);
  block('olm-booster-qd-cap', materials.hood, 23.4, 25.6, [5, 7.4, -2.6, 2.6], [5, 6, -1.6, 1.6]);
  const batch = beamBatch(THREE, parent, geometries, false);
  for (const s of [-1, 1]) {
    // Form-work joints on the sloped pier faces.
    for (let k = 1; k < 7; k += 1) {
      const y = (H * k) / 7;
      for (const f of [-1, 1]) {
        batch.beam([f * (6.6 - (2 * y) / H), y, s * (zAt(y) + 0.03)], [f * xAt(y), y, s * (zAt(y) + 0.03)], 0.09, materials.joint, 'olm-joint-line');
      }
      batch.beam([s * (xAt(y) + 0.03), y, -zAt(y)], [s * (xAt(y) + 0.03), y, zAt(y)], 0.09, materials.joint, 'olm-joint-line');
    }
  }
  batch.flush();
}

// Mid-tower ship quick-disconnect arm: flat walkway deck, deep truss root, tapered head.
export function addQdArm({ THREE, parent, geometries, materials, startX, endX }) {
  const batch = beamBatch(THREE, parent, geometries, true);
  const top = 1.5;
  const stations = [0, 0.14, 0.29, 0.45, 0.63, 0.81, 1];
  const depth = (t) => (t < 0.45 ? 9 - (t / 0.45) * 6 : 3 - ((t - 0.45) / 0.55) * 1.2);
  const node = (t, z, low) => [startX + (endX - startX) * t, top - (low ? depth(t) : 0), z * (1.5 - 0.6 * t)];
  for (let i = 0; i < stations.length; i += 1) {
    const t = stations[i];
    const u = stations[i + 1];
    for (const z of [-1, 1]) {
      batch.beam(node(t, z, false), node(t, z, true), 0.24, materials.web, 'qd-arm-web-post');
      const p = node(t, z, false);
      batch.beam(p, [p[0], p[1] + 1.1, p[2]], 0.07, materials.rail, 'qd-arm-handrail');
      if (u === undefined) continue;
      batch.beam(p, node(u, z, false), 0.42, materials.chord, 'qd-arm-top-chord');
      batch.beam(node(t, z, true), node(u, z, true), 0.4, materials.chord, 'qd-arm-bottom-chord');
      batch.beam(node(t, z, i % 2 === 0), node(u, z, i % 2 !== 0), 0.26, materials.web, 'qd-arm-web');
      const q = node(u, z, false);
      batch.beam([p[0], p[1] + 1.1, p[2]], [q[0], q[1] + 1.1, q[2]], 0.06, materials.rail, 'qd-arm-handrail');
    }
    for (const low of [false, true]) batch.beam(node(t, -1, low), node(t, 1, low), 0.18, materials.web, 'qd-arm-tie');
  }
  for (const z of [-0.45, 0, 0.45]) batch.beam([startX, top + 0.3, z], [endX, top + 0.3, z], 0.24, materials.pipe, 'qd-cryo-pipe');
  batch.beam([endX - 0.7, top - 0.5, 0], [endX + 0.6, top - 0.5, 0], 2.4, materials.chord, 'qd-arm-head', 2.6);
  batch.beam([endX + 0.2, top - 1.6, 0], [endX + 0.2, top - 4.2, 0], 0.5, materials.web, 'qd-umbilical-drop');
  batch.flush();
}

// Low-profile brushed-stainless vertical-stringer reinforcement band wrapping the mid-body
// common-dome / intertank ring (~1 barrel ring tall, flush with the 304L skin — zero protruding
// dark hoops).
export function addStringerBand({ THREE, parent, geometries, materials, radius, y, height, ribs = 104 }) {
  const batch = beamBatch(THREE, parent, geometries, false);
  const at = (a, r, h) => [Math.cos(a) * r, h, Math.sin(a) * r];
  const rimR = radius + 0.024;
  const rimSegs = 64;
  for (const h of [y + 0.02, y + height - 0.02]) {
    for (let k = 0; k < rimSegs; k += 1) {
      const a0 = (TAU * k) / rimSegs;
      const a1 = (TAU * (k + 1)) / rimSegs;
      batch.beam(at(a0, rimR, h), at(a1, rimR, h), 0.04, materials.band, 'mid-body-band-rim', 0.042);
    }
  }
  // Tight circumferential row of uniform low-profile vertical stainless stringer ribs.
  const ribR = radius + 0.036;
  for (let k = 0; k < ribs; k += 1) {
    const a = (TAU * k) / ribs;
    const x = Math.cos(a) * ribR;
    const z = Math.sin(a) * ribR;
    batch.beam([x, y + 0.04, z], [x, y + height - 0.04, z], 0.058, materials.rib, 'mid-body-stringer-rib', 0.058);
  }
  batch.flush();
}

// Vertical external lines with standoff brackets on a cylindrical hull.
export function addHullLines({ THREE, parent, geometries, material, radius, y0, y1, azimuths }) {
  const batch = beamBatch(THREE, parent, geometries, false);
  for (const deg of azimuths) {
    const at = (r, y) => [Math.cos((deg * Math.PI) / 180) * r, y, Math.sin((deg * Math.PI) / 180) * r];
    batch.beam(at(radius + 0.2, y0), at(radius + 0.2, y1), 0.2, material, 'hull-external-line');
    for (let y = y0; y <= y1; y += 3.66) batch.beam(at(radius - 0.02, y), at(radius + 0.3, y), 0.24, material, 'hull-line-bracket');
  }
  batch.flush();
}

/* ── Surfaces ─────────────────────────────────────────────────────────────── */

function paint(THREE, width, height, draw, { srgb = true, repeat = null, mapping } = {}) {
  if (typeof document === 'undefined' || typeof document.createElement !== 'function' || !THREE.CanvasTexture) return null;
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext?.('2d');
  if (!ctx) return null;
  draw(ctx, width, height);
  const texture = new THREE.CanvasTexture(canvas);
  if (srgb && THREE.SRGBColorSpace !== undefined) texture.colorSpace = THREE.SRGBColorSpace;
  if (mapping !== undefined) texture.mapping = mapping;
  if (repeat && THREE.RepeatWrapping !== undefined) {
    texture.wrapS = THREE.RepeatWrapping;
    texture.wrapT = THREE.RepeatWrapping;
    texture.repeat.set(...repeat);
  }
  texture.anisotropy = 8;
  return texture;
}

// Cool sky, neutral ground and alternating bright and dark uprights: the streaks seen on bare steel.
export const createSteelEnvironment = (THREE) => paint(THREE, 512, 256, (ctx, w, h) => {
  const sky = ctx.createLinearGradient(0, 0, 0, h);
  for (const [at, color] of [[0, '#6d8bb5'], [0.38, '#c3d3ea'], [0.49, '#f4f8ff'], [0.51, '#7e838a'], [0.7, '#4c5056'], [1, '#25282d']]) sky.addColorStop(at, color);
  ctx.fillStyle = sky;
  ctx.fillRect(0, 0, w, h);
  const upright = (u, spread, rgb, alpha) => {
    const band = ctx.createLinearGradient((u - spread) * w, 0, (u + spread) * w, 0);
    band.addColorStop(0, `rgba(${rgb},0)`);
    band.addColorStop(0.5, `rgba(${rgb},${alpha})`);
    band.addColorStop(1, `rgba(${rgb},0)`);
    ctx.fillStyle = band;
    ctx.fillRect((u - spread) * w, h * 0.05, spread * 2 * w, h * 0.65);
  };
  for (const [u, spread] of [[0.08, 0.05], [0.2, 0.015], [0.31, 0.04], [0.57, 0.02], [0.69, 0.06], [0.86, 0.02]]) upright(u, spread, '240,245,250', 0.6);
  for (const [u, spread] of [[0.15, 0.03], [0.25, 0.025], [0.42, 0.06], [0.63, 0.03], [0.78, 0.035], [0.94, 0.04]]) upright(u, spread, '40,48,60', 0.45);
}, { mapping: THREE.EquirectangularReflectionMapping });

// Welded 304L: thin girth seams flanked by spot-weld dots, fine dotted stringer columns, short
// stitched vertical joints, and optionally a frosted aft band and a ring of vent slots.
export const createSteelPlating = (THREE, rings, { frost = 0, slotsAt = null } = {}) => paint(THREE, 1024, 4096, (ctx, w, h) => {
  let n = 7;
  const random = () => { n = (n * 16807) % 2147483647; return n / 2147483647; };
  const step = h / rings;
  for (let i = 0; i < rings; i += 1) {
    const top = i * step;
    const tone = Math.round(212 + random() * 12);
    ctx.fillStyle = `rgb(${tone},${tone + 3},${tone + 6})`;
    ctx.fillRect(0, top, w, step + 1);
    ctx.fillStyle = 'rgba(70,78,88,0.35)';
    for (let x = 4; x < w; x += 16) for (let y = top + 16; y < top + step - 10; y += 9) ctx.fillRect(x, y, 2, 2);
    ctx.fillStyle = 'rgba(45,50,60,0.6)';
    for (let x = 2; x < w; x += 8) { ctx.fillRect(x, top + 6, 2, 3); ctx.fillRect(x, top + step - 8, 2, 3); }
    ctx.fillStyle = 'rgba(35,40,48,0.75)';
    ctx.fillRect(0, top, w, 3);
    const x = w * (0.085 + (i % 2) * 0.006);
    ctx.strokeStyle = 'rgba(40,45,55,0.8)';
    ctx.lineWidth = 2;
    for (const dx of [0, 7]) {
      ctx.beginPath();
      for (let k = 0; k <= 14; k += 1) ctx.lineTo(x + dx + (k % 2) * 5, top + 6 + (k * (step - 12)) / 14);
      if (i % 3 !== 2) ctx.stroke();
    }
  }
  for (let i = 0; i < 500; i += 1) {
    ctx.fillStyle = random() > 0.5 ? 'rgba(255,255,255,0.05)' : 'rgba(50,56,66,0.06)';
    ctx.fillRect(random() * w, random() * h, 2 + random() * 6, 40 + random() * 220);
  }
  if (slotsAt !== null) {
    ctx.fillStyle = 'rgba(30,34,42,0.85)';
    for (let x = 0; x < w; x += 16) ctx.fillRect(x, h * slotsAt, 6, h * 0.022);
  }
  if (frost > 0) {
    const y = h * (1 - frost);
    ctx.fillStyle = 'rgba(232,234,232,0.72)';
    ctx.fillRect(0, y, w, h - y);
    for (let i = 0; i < 700; i += 1) {
      ctx.fillStyle = random() > 0.5 ? 'rgba(255,255,255,0.18)' : 'rgba(110,116,122,0.14)';
      ctx.fillRect(random() * w, y - 30 + random() * (h - y), 3 + random() * 9, 20 + random() * 90);
    }
  }
});

// Flat-to-flat width chosen so the windward skin and flaps carry about 18,000 tiles.
export const TILE_WIDTH_M = 0.238;
export const TILE_REPEAT_M = [16 * TILE_WIDTH_M, 16 * TILE_WIDTH_M * (Math.sqrt(3) / 2)];

// Hexagonal heat-shield tiles, 16 columns by 16 rows per repeat.
export const createTileTexture = (THREE, repeat) => paint(THREE, 1024, 887, (ctx, w, h) => {
  ctx.fillStyle = '#2f3238';
  ctx.fillRect(0, 0, w, h);
  const r = w / 16 / Math.sqrt(3);
  let n = 11;
  const random = () => { n = (n * 16807) % 2147483647; return n / 2147483647; };
  const tones = Array.from({ length: 256 }, () => (random() > 0.992 ? 40 + random() * 10 : 21 + random() * 7));
  for (let row = -1; row <= 16; row += 1) {
    for (let col = -1; col <= 16; col += 1) {
      const cx = (col + (row & 1) / 2) * (w / 16);
      const cy = row * (h / 16);
      const tone = Math.round(tones[((row + 16) % 16) * 16 + ((col + 16) % 16)]);
      ctx.fillStyle = `rgb(${tone},${tone + 2},${tone + 6})`;
      ctx.beginPath();
      for (let k = 0; k < 6; k += 1) {
        const a = (Math.PI / 3) * k + Math.PI / 6;
        ctx.lineTo(cx + Math.cos(a) * (r - 1.4), cy + Math.sin(a) * (r - 1.4));
      }
      ctx.fill();
    }
  }
}, { repeat });
