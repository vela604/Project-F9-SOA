/**
 * S22 procedural PBR, hull and Earth texture generator.
 *
 * Everything here is drawn offline onto `<canvas>` with a seeded PRNG — no network assets, no image
 * files, deterministic output. In headless Node (`typeof document === 'undefined'`) every factory
 * returns a null-texture record with a no-op `dispose()`, so the render modules keep their exact
 * geometry behaviour under the test stub.
 *
 * Three.js is injected: textures are created through `THREE.CanvasTexture`, never imported.
 */

import { createPrng } from '../math/prng.js';

const TAU = Math.PI * 2;

const isHeadless = () => typeof document === 'undefined' || typeof document.createElement !== 'function';

function canvasOf(width, height) {
  if (isHeadless()) return null;
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(2, Math.round(width));
  canvas.height = Math.max(2, Math.round(height));
  const ctx = canvas.getContext?.('2d');
  if (!ctx) return null;
  return { canvas, ctx, width: canvas.width, height: canvas.height };
}

function toTexture(THREE, canvas, { srgb = true } = {}) {
  if (!canvas || !THREE?.CanvasTexture) return null;
  const texture = new THREE.CanvasTexture(canvas);
  if (srgb && 'colorSpace' in texture && THREE.SRGBColorSpace !== undefined) texture.colorSpace = THREE.SRGBColorSpace;
  texture.needsUpdate = true;
  return texture;
}

function disposeAll(textures) {
  for (const texture of textures) texture?.dispose?.();
}

/* ────────────────────────────────────────────────────────────── hull ── */

/**
 * Cryogenic white hull with weld seams, cable raceway, reentry soot and stencil banding.
 * @param {object} THREE injected namespace
 * @param {{size?:number, sootStrength?:number, seed?:string}} [options]
 */
export function createHullTextures(THREE, { size = 512, sootStrength = 0.45, markings = false, seed = 'f9-hull' } = {}) {
  const base = canvasOf(size, size);
  const rough = canvasOf(size, size);
  const bump = canvasOf(size, size);
  if (!base || !rough || !bump) {
    return { map: null, roughnessMap: null, bumpMap: null, dispose() {} };
  }
  const rng = createPrng(seed);
  const S = base.width;
  const soot = Math.max(0, Math.min(1, sootStrength));

  /* albedo */
  let ctx = base.ctx;
  ctx.fillStyle = '#f3f6fa';
  ctx.fillRect(0, 0, S, S);

  // Subtle friction-stir circumferential barrel weld seams (hairline, not heavy stripes).
  for (let i = 1; i < 8; i += 1) {
    const y = (S * i) / 8;
    ctx.fillStyle = 'rgba(155, 165, 178, 0.07)';
    ctx.fillRect(0, y, S, Math.max(1, S / 700));
  }

  // Authentic Block 5 reentry thermal soot gradient toward aft end (y -> S).
  if (soot > 0.001) {
    const startY = S * 0.35;
    const gradient = ctx.createLinearGradient(0, startY, 0, S);
    gradient.addColorStop(0, 'rgba(30, 32, 36, 0)');
    gradient.addColorStop(0.55, `rgba(26, 28, 32, ${0.38 * soot})`);
    gradient.addColorStop(1, `rgba(18, 20, 24, ${0.86 * soot})`);
    ctx.fillStyle = gradient;
    ctx.fillRect(0, startY, S, S - startY);

    // Deterministic aerodynamic reentry soot streaks.
    for (let i = 0; i < 240; i += 1) {
      const x = rng.next() * S;
      const w = 1 + rng.next() * Math.max(1.5, S / 150);
      const y = startY + (S - startY) * rng.next() * 0.75;
      const h = (S - y) * (0.25 + 0.75 * rng.next());
      const alpha = (0.02 + 0.10 * rng.next()) * soot;
      ctx.fillStyle = `rgba(16, 18, 22, ${alpha})`;
      ctx.fillRect(x, y, w, h);
    }
  }

  // Authentic SpaceX markings ONLY on Stage 1 upper LOX barrel, placed at u = 0.50 (-Y) and
  // u = 0.00/1.00 (+Y) so they sit cleanly 90 deg away from the +/-X cable raceways (u = 0.25/0.75).
  // Compensates for the 2.26x vertical UV stretch of the 11.5 m circumference x 26 m tall cylinder!
  if (markings) {
    const drawSideMarkings = (cx) => {
      // Exact official 1.9:1 US flag aspect ratio on the 11.5 m x 26 m LOX cylinder.
      const flagW = S * 0.145;
      const flagH = S * 0.034;
      const flagX = cx - flagW / 2;
      const flagY = S * 0.08;
      ctx.fillStyle = '#f5f7fa';
      ctx.fillRect(flagX, flagY, flagW, flagH);
      for (let i = 0; i < 13; i += 1) {
        if (i % 2 === 0) {
          ctx.fillStyle = '#b82e28';
          ctx.fillRect(flagX, flagY + (flagH * i) / 13, flagW, flagH / 13);
        }
      }
      const cantonW = flagW * 0.40;
      const cantonH = flagH * (7 / 13);
      ctx.fillStyle = '#1b3872';
      ctx.fillRect(flagX, flagY, cantonW, cantonH);
      // Subtle star grid in canton
      ctx.fillStyle = 'rgba(245, 248, 255, 0.85)';
      for (let r = 0; r < 5; r += 1) {
        for (let c = 0; c < 6; c += 1) {
          ctx.fillRect(
            flagX + cantonW * (0.10 + (c * 0.80) / 5),
            flagY + cantonH * (0.12 + (r * 0.76) / 4),
            Math.max(1, S / 320),
            Math.max(1, S / 640),
          );
        }
      }

      // Bold, wide SpaceX vertical lettering (2.15x horizontal scale cancels 2.26x cylinder stretch).
      const letters = ['S', 'P', 'A', 'C', 'E', 'X'];
      ctx.fillStyle = '#1d497f';
      ctx.font = `700 ${Math.max(11, Math.round(S * 0.036))}px "Helvetica Neue", Arial, sans-serif`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      if (typeof ctx.fillText === 'function') {
        for (let i = 0; i < letters.length; i += 1) {
          const cy = S * (0.21 + i * 0.085);
          if (typeof ctx.save === 'function' && typeof ctx.scale === 'function') {
            ctx.save();
            ctx.translate(cx, cy);
            ctx.scale(2.15, 1.0);
            ctx.fillText(letters[i], 0, 0);
            ctx.restore();
          } else {
            ctx.fillText(letters[i], cx, cy);
          }
        }
      }
    };
    drawSideMarkings(S * 0.50);
    drawSideMarkings(0);
    drawSideMarkings(S);
  }

  /* roughness: satin-white paint 0.44, soot 0.84 */
  ctx = rough.ctx;
  ctx.fillStyle = '#707070';
  ctx.fillRect(0, 0, S, S);
  if (soot > 0.001) {
    const startY = S * 0.35;
    for (let i = 0; i < 160; i += 1) {
      ctx.fillStyle = `rgba(214, 214, 214, ${(0.18 + 0.5 * rng.next()) * soot})`;
      ctx.fillRect(rng.next() * S, startY + (S - startY) * rng.next(), 1 + rng.next() * 3, S * 0.22);
    }
  }

  /* bump: subtle weld ridges */
  ctx = bump.ctx;
  ctx.fillStyle = '#808080';
  ctx.fillRect(0, 0, S, S);
  for (let i = 1; i < 8; i += 1) {
    ctx.fillStyle = '#8c8c8c';
    ctx.fillRect(0, (S * i) / 8, S, Math.max(1, S / 500));
  }

  return {
    map: toTexture(THREE, base.canvas),
    roughnessMap: toTexture(THREE, rough.canvas, { srgb: false }),
    bumpMap: toTexture(THREE, bump.canvas, { srgb: false }),
    dispose() {
      disposeAll([this.map, this.roughnessMap, this.bumpMap]);
    },
  };
}

/* ─────────────────────────────────────────────────────── carbon weave ── */

/** Crisp 2×2 diagonal carbon-fibre weave for interstage / legs / Octaweb. */
export function createCarbonWeaveTextures(THREE, { size = 256 } = {}) {
  const base = canvasOf(size, size);
  const bump = canvasOf(size, size);
  if (!base || !bump) return { map: null, bumpMap: null, dispose() {} };
  const S = base.width;
  const cell = Math.max(4, Math.round(S / 32));

  let ctx = base.ctx;
  ctx.fillStyle = '#16191f';
  ctx.fillRect(0, 0, S, S);
  for (let y = 0; y < S; y += cell) {
    for (let x = 0; x < S; x += cell) {
      const flip = ((x / cell) + (y / cell)) % 2 === 0;
      ctx.fillStyle = flip ? '#222730' : '#1b1f27';
      ctx.beginPath();
      ctx.moveTo(x, y + cell);
      ctx.lineTo(x + cell, y);
      ctx.lineTo(x + cell, y + cell / 2);
      ctx.lineTo(x + cell / 2, y + cell);
      ctx.closePath();
      ctx.fill();
    }
  }

  ctx = bump.ctx;
  ctx.fillStyle = '#606060';
  ctx.fillRect(0, 0, S, S);
  for (let y = 0; y < S; y += cell) {
    for (let x = 0; x < S; x += cell) {
      const flip = ((x / cell) + (y / cell)) % 2 === 0;
      ctx.strokeStyle = flip ? '#d0d0d0' : '#303030';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(x, y + cell);
      ctx.lineTo(x + cell, y);
      ctx.stroke();
    }
  }

  return {
    map: toTexture(THREE, base.canvas),
    bumpMap: toTexture(THREE, bump.canvas, { srgb: false }),
    dispose() {
      disposeAll([this.map, this.bumpMap]);
    },
  };
}

/* ───────────────────────────────────────────────────────────── earth ── */

/** Simplified continent outlines as [lon, lat] polygons (equirectangular projection). */
const CONTINENTS = Object.freeze([
  // North America (incl. Florida / Gulf of Mexico).
  [[-168, 65], [-150, 60], [-130, 55], [-124, 40], [-115, 30], [-105, 20], [-97, 26], [-90, 29], [-84, 29], [-80.3, 25], [-81, 31], [-75, 35], [-70, 42], [-65, 45], [-55, 50], [-60, 60], [-80.3, 73], [-95, 72], [-120, 70], [-140, 70]],
  // Greenland.
  [[-55, 60], [-20, 70], [-20, 82], [-60, 82]],
  // South America.
  [[-81, 12], [-60, 12], [-50, 0], [-35, -6], [-40, -20], [-55, -35], [-65, -55], [-73, -50], [-80.3, -30], [-81, -5]],
  // Europe.
  [[-10, 36], [-10, 50], [5, 58], [10, 44], [20, 40], [30, 40], [40, 45], [30, 60], [20, 70], [5, 70], [-5, 58]],
  // Africa.
  [[-17, 15], [-10, 30], [10, 37], [32, 32], [43, 12], [50, -15], [35, -35], [18, -35], [12, -18], [9, 4]],
  // Asia (incl. India / Himalayas).
  [[30, 40], [45, 12], [55, 25], [70, 25], [80.3, 10], [95, 5], [105, 10], [120, 22], [140, 35], [160, 50], [140, 60], [100, 60], [60, 55], [40, 45]],
  // Australia.
  [[114, -22], [130, -12], [142, -10], [153, -25], [150, -38], [130, -35], [115, -34]],
  // Antarctica band.
  [[-180, -70], [-120, -68], [-60, -72], [0, -70], [60, -68], [120, -72], [180, -70], [180, -90], [-180, -90]],
]);

const ISLANDS = Object.freeze([
  // Japan, UK, Madagascar, Indonesia, New Zealand.
  [[130, 31], [140, 35], [145, 43], [141, 45], [136, 37], [129, 33]],
  [[-6, 50], [-2, 58], [2, 53], [0, 50]],
  [[43, -12], [50, -16], [48, -25], [44, -22]],
  [[95, 5], [120, -5], [140, -8], [120, 2], [100, 2]],
  [[166, -46], [174, -41], [178, -38], [172, -44]],
]);

/** City-light clusters: [lon, lat, dots, spread]. */
const CITY_CLUSTERS = Object.freeze([
  [-74, 40, 70, 9], [-80.3, 26, 40, 6], [-87, 41, 35, 7], [-95, 30, 25, 7],
  [-118, 34, 35, 8], [-99, 19, 25, 6],
  [2, 48, 55, 7], [13, 52, 40, 8], [-1, 52, 35, 6], [12, 42, 30, 6],
  [77, 28, 55, 9], [88, 22, 45, 8], [72, 19, 30, 7],
  [121, 31, 60, 8], [139, 35, 55, 7], [127, 37, 35, 6], [114, 22, 40, 6],
  [151, -34, 20, 6], [153, -27, 15, 6],
  [-46, -23, 30, 7], [-58, -34, 20, 6], [-43, -22, 25, 6],
  [31, 30, 25, 6], [28, -26, 20, 6], [3, 6, 20, 6],
]);

function project(width, height, lon, lat) {
  return [((lon + 180) / 360) * width, ((90 - lat) / 180) * height];
}

function drawPolygon(ctx, width, height, points, { fill = null, stroke = null, lineWidth = 1 } = {}) {
  if (!points || points.length < 3) return;
  ctx.beginPath();
  points.forEach(([lon, lat], index) => {
    const [x, y] = project(width, height, lon, lat);
    if (index === 0) ctx.moveTo(x, y);
    else ctx.lineTo(x, y);
  });
  ctx.closePath();
  if (fill) {
    ctx.fillStyle = fill;
    ctx.fill();
  }
  if (stroke) {
    ctx.strokeStyle = stroke;
    ctx.lineWidth = lineWidth;
    ctx.stroke();
  }
}

/**
 * Realistic stylised Earth: bathymetry, continent polygons, deserts/forests/ice, glossy ocean
 * roughness and warm night-side city lights.
 * @param {{width?:number, height?:number, seed?:string}} [options]
 */
export function createEarthTextures(THREE, { width = 1024, height = 512, seed = 's22-earth' } = {}) {
  const base = canvasOf(width, height);
  const rough = canvasOf(width, height);
  const emissive = canvasOf(width, height);
  if (!base || !rough || !emissive) {
    return { map: null, roughnessMap: null, emissiveMap: null, dispose() {} };
  }
  const rng = createPrng(seed);
  const W = base.width;
  const H = base.height;

  /* albedo: deep ocean → mid-blue → turquoise shelves */
  let ctx = base.ctx;
  const ocean = ctx.createLinearGradient(0, 0, 0, H);
  ocean.addColorStop(0, '#08203a');
  ocean.addColorStop(0.3, '#061428');
  ocean.addColorStop(0.5, '#0b2545');
  ocean.addColorStop(0.7, '#061428');
  ocean.addColorStop(1, '#08203a');
  ctx.fillStyle = ocean;
  ctx.fillRect(0, 0, W, H);

  // Subtle ocean current bands.
  for (let i = 0; i < 40; i += 1) {
    const y = rng.next() * H;
    ctx.fillStyle = `rgba(20, 66, 107, ${0.04 + 0.08 * rng.next()})`;
    ctx.fillRect(0, y, W, 2 + rng.next() * 6);
  }

  // Continental shelves + land.
  for (const polygon of [...CONTINENTS, ...ISLANDS]) {
    drawPolygon(ctx, W, H, polygon, { stroke: '#14426b', lineWidth: 6 });
  }
  for (const polygon of CONTINENTS) {
    drawPolygon(ctx, W, H, polygon, { fill: '#46663d' });
  }
  for (const polygon of ISLANDS) {
    drawPolygon(ctx, W, H, polygon, { fill: '#3c5c39' });
  }

  // Land variation clipped inside the continent shapes: forests, temperate ochre, deserts, ranges.
  const landClip = () => {
    ctx.save();
    ctx.beginPath();
    for (const polygon of [...CONTINENTS, ...ISLANDS]) {
      polygon.forEach(([lon, lat], index) => {
        const [x, y] = project(W, H, lon, lat);
        if (index === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      });
      ctx.closePath();
    }
    ctx.clip();
  };
  landClip();
  for (let i = 0; i < 900; i += 1) {
    const x = rng.next() * W;
    const y = rng.next() * H;
    const r = 2 + rng.next() * 14;
    const roll = rng.next();
    const color = roll < 0.42 ? '38, 77, 44' : roll < 0.75 ? '70, 102, 61' : '122, 112, 74';
    ctx.fillStyle = `rgba(${color}, ${0.12 + 0.22 * rng.next()})`;
    ctx.beginPath();
    ctx.ellipse(x, y, r, r * (0.5 + 0.5 * rng.next()), rng.next() * TAU, 0, TAU);
    ctx.fill();
  }
  // Deserts: Sahara / Arabia.
  for (const [lon, lat, rx, ry] of [[15, 23, 34, 12], [45, 22, 20, 10], [-108, 32, 12, 8], [133, -25, 16, 9]]) {
    const [x, y] = project(W, H, lon, lat);
    ctx.fillStyle = 'rgba(199, 177, 135, 0.65)';
    ctx.beginPath();
    ctx.ellipse(x, y, (rx / 360) * W, (ry / 180) * H, 0, 0, TAU);
    ctx.fill();
  }
  // Snow-capped ranges: Himalayas, Andes, Rockies.
  for (const points of [
    [[73, 36], [95, 30], [105, 28]],
    [[-70, -15], [-68, -30], [-71, -45]],
    [[-122, 48], [-110, 40], [-105, 32]],
  ]) {
    ctx.strokeStyle = 'rgba(216, 226, 235, 0.85)';
    ctx.lineWidth = 3;
    ctx.beginPath();
    points.forEach(([lon, lat], index) => {
      const [x, y] = project(W, H, lon, lat);
      if (index === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    });
    ctx.stroke();
  }
  ctx.restore();

  // Polar ice caps.
  const iceTop = ctx.createLinearGradient(0, 0, 0, H * 0.12);
  iceTop.addColorStop(0, '#eef5fc');
  iceTop.addColorStop(1, 'rgba(238, 245, 252, 0)');
  ctx.fillStyle = iceTop;
  ctx.fillRect(0, 0, W, H * 0.12);
  const iceBottom = ctx.createLinearGradient(0, H, 0, H * 0.88);
  iceBottom.addColorStop(0, '#eef5fc');
  iceBottom.addColorStop(1, 'rgba(238, 245, 252, 0)');
  ctx.fillStyle = iceBottom;
  ctx.fillRect(0, H * 0.88, W, H * 0.12);

  /* roughness: glossy ocean 0.22, matte land 0.88, ice 0.45 */
  ctx = rough.ctx;
  ctx.fillStyle = '#383838';
  ctx.fillRect(0, 0, W, H);
  for (const polygon of CONTINENTS) drawPolygon(ctx, W, H, polygon, { fill: '#e0e0e0' });
  for (const polygon of ISLANDS) drawPolygon(ctx, W, H, polygon, { fill: '#d0d0d0' });
  ctx.fillStyle = '#737373';
  ctx.fillRect(0, 0, W, H * 0.1);
  ctx.fillRect(0, H * 0.9, W, H * 0.1);

  /* emissive: warm city lights along realistic coastal corridors */
  ctx = emissive.ctx;
  ctx.fillStyle = '#000000';
  ctx.fillRect(0, 0, W, H);
  for (const [lon, lat, dots, spread] of CITY_CLUSTERS) {
    for (let i = 0; i < dots; i += 1) {
      const jx = (rng.next() - 0.5) * 2 * spread;
      const jy = (rng.next() - 0.5) * spread;
      const [x, y] = project(W, H, lon + jx, lat + jy);
      const r = 0.7 + rng.next() * 1.6;
      ctx.fillStyle = `rgba(255, 190, 102, ${0.45 + 0.5 * rng.next()})`;
      ctx.beginPath();
      ctx.arc(x, y, r, 0, TAU);
      ctx.fill();
    }
  }

  return {
    map: toTexture(THREE, base.canvas),
    roughnessMap: toTexture(THREE, rough.canvas, { srgb: false }),
    emissiveMap: toTexture(THREE, emissive.canvas),
    dispose() {
      disposeAll([this.map, this.roughnessMap, this.emissiveMap]);
    },
  };
}

/* ───────────────────────────────────────────────────────────── clouds ── */

/** Transparent RGBA cloud deck: ITCZ belt, mid-latitude cyclones and polar wisps. */
export function createCloudTexture(THREE, { width = 1024, height = 512, seed = 's22-clouds' } = {}) {
  const base = canvasOf(width, height);
  if (!base) return { map: null, dispose() {} };
  const rng = createPrng(seed);
  const W = base.width;
  const H = base.height;
  const ctx = base.ctx;
  ctx.clearRect(0, 0, W, H);

  const puff = (x, y, radius, alpha) => {
    const gradient = ctx.createRadialGradient(x, y, 0, x, y, radius);
    gradient.addColorStop(0, `rgba(255, 255, 255, ${alpha})`);
    gradient.addColorStop(0.55, `rgba(250, 252, 255, ${alpha * 0.55})`);
    gradient.addColorStop(1, 'rgba(255, 255, 255, 0)');
    ctx.fillStyle = gradient;
    ctx.beginPath();
    ctx.arc(x, y, radius, 0, TAU);
    ctx.fill();
  };

  // ITCZ equatorial belt.
  for (let i = 0; i < 260; i += 1) {
    const x = rng.next() * W;
    const y = H * 0.5 + (rng.next() - 0.5) * H * 0.12;
    puff(x, y, 8 + rng.next() * 26, 0.16 + 0.26 * rng.next());
  }
  // Mid-latitude swirling cyclone bands.
  for (const band of [0.22, 0.34, 0.66, 0.78]) {
    for (let i = 0; i < 120; i += 1) {
      const x = rng.next() * W;
      const y = H * band + (rng.next() - 0.5) * H * 0.1;
      puff(x, y, 6 + rng.next() * 20, 0.12 + 0.3 * rng.next());
    }
  }
  // Polar wisps.
  for (let i = 0; i < 90; i += 1) {
    const x = rng.next() * W;
    const y = rng.next() < 0.5 ? H * (0.04 + 0.05 * rng.next()) : H * (0.91 + 0.05 * rng.next());
    puff(x, y, 10 + rng.next() * 30, 0.08 + 0.16 * rng.next());
  }

  return {
    map: toTexture(THREE, base.canvas),
    dispose() {
      disposeAll([this.map]);
    },
  };
}
