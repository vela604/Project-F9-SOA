// One model per payload id, used by BOTH the 2D drawing and 3D. To add a payload, add one entry.
// Units: x, y in payload radii; z (from the base) and height in payload lengths.
const box = (x, y, z, w, d, h, c) => ({ t: 'box', x, y, z, w, d, h, c });
const cyl = (x, y, z, r0, r1, h, c) => ({ t: 'cyl', x, y, z, r0, r1, h, c });
const dish = (x, y, z, r, c = 'white') => ({ t: 'dish', x, y, z, r, c });
const many = (n, f) => Array.from({ length: n }, (_, i) => f(i));
export const COLORS = { gold: '#e0b14e', panel: '#1f4591', dark: '#33415f', white: '#eef2f9', steel: '#8b98ad', warn: '#d98b1f' };

export const MODELS = {
  'starlink-batch': [ // two columns of flat-packed satellites with tension rods
    cyl(0, 0, 0, 0.8, 0.7, 0.07, 'dark'),
    ...many(12, (i) => [-0.42, 0.42].map((x) => box(x, 0, 0.09 + i * 0.072, 0.78, 1.25, 0.05, i % 2 ? 'steel' : 'dark'))).flat(),
    ...[-0.86, 0, 0.86].map((x) => box(x, -0.66, 0.07, 0.05, 0.05, 0.9, 'white')),
    box(0, 0, 0.955, 1.7, 1.3, 0.025, 'panel'),
  ],
  'geo-comsat': [ // gold bus, folded arrays, side reflectors, apogee nozzle, feed tower
    cyl(0, 0, 0, 0.42, 0.2, 0.12, 'dark'), box(0, 0, 0.12, 1, 0.95, 0.6, 'gold'),
    ...[-1, 1].flatMap((s) => many(3, (i) => box(s * (0.58 + i * 0.08), 0, 0.16, 0.05, 0.85, 0.52, 'panel'))),
    ...[-1, 1].map((s) => dish(s * 0.34, -0.55, 0.5, 0.36)),
    box(0, 0, 0.72, 0.75, 0.7, 0.03, 'steel'), cyl(0, 0, 0.75, 0.06, 0.06, 0.14, 'steel'),
    cyl(0, 0, 0.83, 0.12, 0.55, 0.09, 'white'), cyl(0, 0, 0.92, 0.02, 0.02, 0.08, 'dark'),
  ],
  'mass-sim-light': [ // bolted steel ballast discs on an adapter, hazard band, lift lugs
    cyl(0, 0, 0, 0.9, 0.6, 0.16, 'dark'),
    ...many(4, (i) => [cyl(0, 0, 0.17 + i * 0.18, 0.82, 0.82, 0.14, 'steel'), cyl(0, 0, 0.31 + i * 0.18, 0.92, 0.92, 0.035, 'dark')]).flat(),
    cyl(0, 0, 0.48, 0.835, 0.835, 0.06, 'warn'),
    ...[-0.55, 0.55].map((x) => box(x, 0, 0.89, 0.12, 0.2, 0.1, 'warn')),
  ],
  reference: [ // generic canister for the vehicle reference and not-yet-modelled payloads
    cyl(0, 0, 0, 0.6, 0.85, 0.14, 'dark'), cyl(0, 0, 0.14, 0.85, 0.85, 0.68, 'white'),
    ...[0.2, 0.74].map((z) => cyl(0, 0, z, 0.87, 0.87, 0.04, 'steel')), cyl(0, 0, 0.82, 0.85, 0.35, 0.18, 'steel'),
  ],
};
const modelOf = (id) => MODELS[id] ?? MODELS.reference;

export function payloadSvg(id, cx, base, r, len) {
  return [...modelOf(id)].sort((a, b) => b.y - a.y).map((m) => {
    const x = cx + m.x * r, y = base - m.z * len, style = `style="fill:${COLORS[m.c]}"`;
    if (m.t === 'dish') return `<ellipse ${style} cx="${x}" cy="${y}" rx="${m.r * r}" ry="${m.r * r}"/>`;
    const top = y - m.h * len, a = (m.t === 'box' ? m.w / 2 : m.r0) * r, b = (m.t === 'box' ? m.w / 2 : m.r1) * r;
    return `<path ${style} d="M${x - a} ${y}L${x - b} ${top}H${x + b}L${x + a} ${y}Z"/>`;
  }).join('');
}

export function payloadModel(THREE, id, r, len) {
  const group = new THREE.Group(), mats = {};
  const mat = (c) => (mats[c] ??= new THREE.MeshStandardMaterial({ color: COLORS[c], metalness: 0.35, roughness: 0.4 }));
  for (const m of modelOf(id)) {
    let geo, z = (m.z + (m.h ?? 0) / 2) * len;
    if (m.t === 'box') geo = new THREE.BoxGeometry(m.w * r, m.d * r, m.h * len);
    else if (m.t === 'cyl') geo = new THREE.CylinderGeometry(m.r1 * r, m.r0 * r, m.h * len, 32).rotateX(Math.PI / 2);
    else geo = new THREE.SphereGeometry(m.r * r, 32, 16).scale(1, 0.25, 1);
    const mesh = new THREE.Mesh(geo, mat(m.c));
    mesh.position.set(m.x * r, m.y * r, z);
    group.add(mesh);
  }
  return group;
}
