// Vehicle Control visuals: blueprint profile, engine-bay plan and on-demand 3D.
// Everything is drawn from the built assembly (positions, lengths, radii), not from artwork.

import { YAW } from './zads-fleet-view.js';
import { payloadSvg } from './zads-payload-models.js';

const esc = (s) => String(s).replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);
export const shortName = (name) => String(name).replace(/^(F9B5|F9|FH|Falcon 9|Falcon Heavy)\s+/i, '')
  .replace(/^(?:(?:core|sl|sr)-)?fairing-([ab])$/, (m, h) => `fairing half ${h.toUpperCase()}`)
  .replace(/^(core-|sl-|sr-)?gridfin-(\d)$/, (m, side, n) => `${side ?? ''}grid fin ${n}`)
  .replace(/^./, (c) => c.toUpperCase());
const bayName = (b) => `${{ 'core-': 'Core · ', 'sl-': 'Left booster · ', 'sr-': 'Right booster · ' }[b.id.match(/^(core-|sl-|sr-)/)?.[1]] ?? ''}${shortName(b.name)}`;

/** Flatten a built vehicle into drawable records in metres (z up from the aft plane). */
export function geometryOf(built, itemFor) {
  const { assembly, info } = built;
  assembly.massProperties();
  return info.parts.map(({ id, kind, stage }) => {
    const node = assembly.get(id);
    const [x, y, z] = assembly.transformOf(id).position;
    const item = itemFor(id);
    const g = node.capabilities.geometry;
    const tank = item?.part?.tank, body = item?.part?.body;
    const p = g?.params ?? {};
    const slot = node.capabilities.engineSlot;
    const engine = node.capabilities.resolvedEngine;
    const length = node.attachPoints?.fwd?.position?.[2] ?? body?.lengthM ?? 0;
    return {
      id, kind, stage, x, y, z, length, slot, engine,
      name: kind === 'engine' ? engine.name : (node.name && node.name !== id ? node.name : item?.name ?? id),
      type: kind === 'engine' ? 'engine' : tank ? 'tank' : g?.type ?? body?.kind ?? 'body',
      radius: p.radius ?? p.outerRadius ?? p.aftRadius ?? tank?.params?.outerRadius ?? body?.radiusM ?? null,
      topRadius: p.forwardRadius ?? null,
      params: p, tank, mass: node.local?.mass ?? 0,
    };
  });
}

export function drawProfile(el, parts, { selected, cgM, dryNote = '' } = {}) {
  const W = Math.max(300, el.clientWidth), H = Math.max(400, el.clientHeight);
  const solid = parts.filter((p) => p.type !== 'engine');
  const top = Math.max(...solid.map((p) => p.z + p.length));
  const bottom = Math.min(0, ...parts.map((p) => p.z));
  const hull = Math.max(...solid.map((p) => Math.abs(p.x) + (p.radius ?? 0)), 1);
  const k = Math.min((H - 56) / (top - bottom), (W * 0.2) / hull);
  const cx = W * 0.36, Y = (z) => H - 28 - (z - bottom) * k, X = (x) => cx + x * k;
  const axisX = (p) => (Math.abs(p.x) > 3 ? Math.sign(p.x) * Math.round(Math.abs(p.x) * 100) / 100 : 0);
  const hullAt = (p) => Math.max(1, ...solid.filter((q) => (q.type === 'tank' || q.type === 'cylinder') && axisX(q) === axisX(p) && q.stage === p.stage).map((q) => q.radius ?? 0));
  const box = (x, z, r, len) => `M${X(x - r)} ${Y(z)}V${Y(z + len)}H${X(x + r)}V${Y(z)}Z`;

  const shape = (p) => {
    const r = p.radius ?? 0;
    if (p.type === 'ogiveCylinder') {
      const c = p.params.cylinderLength, o = p.params.ogiveLength, mid = Y(p.z + c), tip = Y(p.z + c + o);
      if (p.kind === 'fairing' && /[ab]$/.test(p.id)) {
        const e = X(p.x + (p.id.endsWith('a') ? -r : r));
        return `<path d="M${X(p.x)} ${Y(p.z)}H${e}V${mid}Q${e} ${tip + (mid - tip) * 0.35} ${X(p.x)} ${tip}Z"/>`;
      }
      return `<path d="M${X(p.x - r)} ${Y(p.z)}V${mid}Q${X(p.x - r)} ${tip + (mid - tip) * 0.35} ${X(p.x)} ${tip}Q${X(p.x + r)} ${tip + (mid - tip) * 0.35} ${X(p.x + r)} ${mid}V${Y(p.z)}Z"/>`;
    }
    if (p.type === 'frustum') return `<path d="M${X(p.x - r)} ${Y(p.z)}L${X(p.x - p.topRadius)} ${Y(p.z + p.length)}H${X(p.x + p.topRadius)}L${X(p.x + r)} ${Y(p.z)}Z"/>`;
    if (p.type === 'tank') {
      const a = p.tank.params.aftDomeHeight * k, f = p.tank.params.forwardDomeHeight * k;
      const t = Y(p.z + p.length), b = Y(p.z), l = X(p.x - r), rr = X(p.x + r);
      return `<path d="${box(p.x, p.z, r, p.length)}"/><path class="dash" d="M${l} ${t + f}Q${X(p.x)} ${t - f} ${rr} ${t + f}M${l} ${b - a}Q${X(p.x)} ${b + a} ${rr} ${b - a}"/>`;
    }
    const strip = (axis, angle, reach, width, z, len) => {
      const a = angle + YAW, w = width * Math.max(Math.abs(Math.sin(a)), 0.35);
      return `<path${Math.sin(a) > 0 ? ' class="back"' : ''} d="${box(axis + reach * Math.cos(a), z, w / 2, len)}"/>`;
    };
    if (p.type === 'legSet') {
      const reach = hullAt(p) + 0.25 + (p.push ?? 0);
      return [0, 1, 2, 3].map((i) => strip(p.x, i * Math.PI / 2, reach, 0.6, p.z, p.params.legLength)).join('');
    }
    if (p.kind === 'gridfin') {
      const ax = axisX(p);
      return strip(ax, Math.atan2(p.y, p.x - ax), hullAt(p) + 0.45 + (p.push ?? 0), 1.3, p.z - 0.6, 1.2);
    }
    if (p.kind === 'payload') return payloadSvg(p.model, X(p.x), Y(p.z), r * k, p.length * k);
    return `<path d="${box(p.x, p.z, r, Math.max(p.length, 0.25))}"/>`;
  };

  const rank = (p) => ({ engine: 2, legSet: 2 }[p.type] ?? (p.kind === 'payload' ? 4 : p.kind === 'gridfin' ? 3 : 1));
  const engines = (p) => {
    const e = p.engine.performance?.exitDiameter?.value ?? 1, r = e / 2, h = Math.min(e * 1.6, 3);
    return `<path d="M${X(p.x - r)} ${Y(p.z)}L${X(p.x - r * 0.4)} ${Y(p.z + h)}H${X(p.x + r * 0.4)}L${X(p.x + r)} ${Y(p.z)}Z"/>`;
  };
  // side view: engines hidden behind one another are drawn once
  const drawn = new Set();
  const visible = parts.filter((p) => { if (p.type !== 'engine') return true; const key = `${Math.round(p.x * 2)}:${Math.round(p.z)}`; return !drawn.has(key) && !!drawn.add(key); });
  const engineCount = parts.filter((p) => p.type === 'engine').length;
  const body = visible.sort((a, b) => rank(a) - rank(b)).map((p) =>
    `<g class="pt k-${p.type === 'engine' ? 'engine' : p.kind}${p.id === selected ? ' on' : ''}" data-part="${esc(p.id)}">${p.type === 'engine' ? engines(p) : shape(p)}</g>`).join('');

  // leader labels: one per distinct name, pushed apart so they never collide
  const seen = new Set();
  const labels = solid.filter((p) => !['gridfin', 'rcs'].includes(p.kind)).sort((a, b) => (b.z + b.length / 2) - (a.z + a.length / 2))
    .filter((p) => { const n = shortName(p.name).replace(/^Fairing half .$/, 'Fairing'); if (seen.has(n)) return false; seen.add(n); p.label = n; return true; });
  const lx = Math.min(W * 0.58, X(hull) + 40);
  let last = 4;
  const notes = labels.map((p) => {
    const at = Y(p.z + p.length / 2), y = Math.max(last + 17, at);
    last = y;
    const max = Math.max(10, Math.floor((W - lx - 8) / 6));
    const text = p.label.length > max ? `${p.label.slice(0, max - 1)}…` : p.label;
    return `<g class="pt${p.id === selected ? ' on' : ''}" data-part="${esc(p.id)}"><path class="lead" d="M${X(p.x + (p.radius ?? 0))} ${at}L${lx - 8} ${y}H${lx - 3}"/><text x="${lx}" y="${y + 3.5}">${esc(text)}</text></g>`;
  }).join('');

  const dx = Math.max(30, X(-hull) - 30);
  const ticks = [];
  for (let m = 0; m <= top; m += 10) ticks.push(`<path class="lead" d="M${dx - 3} ${Y(m)}h6"/><text class="dim" x="${dx - 7}" y="${Y(m) + 3}" text-anchor="end">${m}</text>`);
  const person = `<g class="man" transform="translate(${X(-hull) - 10} ${Y(0)})"><circle cy="${-1.62 * k}" r="${0.17 * k}"/><path d="M0 ${-1.45 * k}V${-0.75 * k}L${-0.25 * k} 0M0 ${-0.75 * k}L${0.25 * k} 0M${-0.3 * k} ${-1.05 * k}L0 ${-1.3 * k}L${0.3 * k} ${-1.05 * k}"/></g>`;
  const cg = Number.isFinite(cgM) ? `<g class="cg"><circle cx="${X(0)}" cy="${Y(cgM)}" r="5"/><path d="M${X(0) - 9} ${Y(cgM)}h18M${X(0)} ${Y(cgM) - 9}v18"/><text class="dim" x="${dx - 22}" y="${Y(cgM) + 3}" text-anchor="end">CG ${cgM.toFixed(1)} m</text></g>` : '';

  el.innerHTML = `<svg class="bp" viewBox="0 0 ${W} ${H}" role="img" aria-label="Side profile, ${top.toFixed(1)} metres">
    <g class="ruler"><path class="lead" d="M${dx} ${Y(0)}V${Y(top)}M${dx - 6} ${Y(top)}h12"/>${ticks.join('')}
    <text x="${dx}" y="${Y(top) - 8}" text-anchor="middle">${top.toFixed(1)} m</text></g>
    <path class="lead" d="M16 ${Y(0)}H${W - 16}"/>${person}${body}${cg}${notes}
    ${!dryNote && engineCount ? `<text class="dim" x="${W - 10}" y="${H - 8}" text-anchor="end">${parts.length} parts, ${engineCount} engines</text>` : ''}
    ${dryNote ? `<text class="dim" x="${W - 10}" y="${H - 8}" text-anchor="end">${esc(dryNote)}</text>` : ''}</svg>`;
}

/** Plan view from aft of every engine bay. `bays`: [{id,name,layout,hullRadius,exitM}] */
export function drawEngines(el, bays, selected) {
  el.innerHTML = `<div class="bays">${bays.map((b) => {
    const R = b.hullRadius;
    const dots = b.layout.slots.map((s) => {
      const d = s.exitDiameterM ?? b.exitM(s.engineId) ?? 1;
      return `<circle class="${s.capabilities.gimbal ? 'gim' : 'fix'}" cx="${s.position.y}" cy="${-s.position.z}" r="${d / 2}"/>`;
    }).join('');
    const m = R * 1.12;
    return `<button class="bay" type="button" data-part="${esc(b.id)}" aria-pressed="${b.id === selected}">
      <svg viewBox="${-m} ${-m} ${2 * m} ${2 * m}"><circle class="hullc" r="${R}"/>${dots}</svg>
      <span>${esc(bayName(b))}</span><small class="soft">${b.layout.slots.length} engine${b.layout.slots.length > 1 ? 's' : ''}</small></button>`;
  }).join('')}</div><p class="soft key">Filled: gimballing. Outline: fixed. View from aft.</p>`;
}

/** On-demand 3D of the built assembly. Three.js loads only when this view is opened. */
export async function mount3D(el, assembly) {
  const [THREE, mesh] = await Promise.all([import('three'), import('../../src/render/models/vehicle-mesh.js')]);
  const canvas = document.createElement('canvas');
  canvas.className = 'gl';
  const renderer = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: true });
  renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
  const scene = new THREE.Scene(), camera = new THREE.PerspectiveCamera(28, 1, 1, 2000), turn = new THREE.Group();
  const rig = mesh.buildVehicleMesh(assembly, { THREE, detailLevel: 'medium', segments: 32, textureSize: 256 });
  rig.group.rotation.x = -Math.PI / 2;
  turn.add(rig.group); scene.add(turn);
  scene.add(new THREE.HemisphereLight(0xffffff, 0x59616f, 2.2));
  const sun = new THREE.DirectionalLight(0xffffff, 2.4); sun.position.set(40, 80, 60); scene.add(sun);
  const box = new THREE.Box3().setFromObject(turn), size = box.getSize(new THREE.Vector3()), mid = box.getCenter(new THREE.Vector3());
  let zoom = 1;
  const draw = () => {
    const w = el.clientWidth, h = el.clientHeight;
    if (!w || !h) return;
    renderer.setSize(w, h, false);
    camera.aspect = w / h; camera.updateProjectionMatrix();
    const half = Math.tan((camera.fov * Math.PI) / 360);
    const dist = Math.max(size.y / 2 / half, size.x / 2 / half / camera.aspect) * 1.14 * zoom;
    camera.position.set(0, mid.y, dist); camera.lookAt(0, mid.y, 0);
    renderer.render(scene, camera);
  };
  let px = null;
  canvas.onpointerdown = (e) => { px = e.clientX; canvas.setPointerCapture(e.pointerId); };
  canvas.onpointermove = (e) => { if (px !== null) { turn.rotation.y += (e.clientX - px) * 0.01; px = e.clientX; draw(); } };
  canvas.onpointerup = canvas.onpointercancel = () => { px = null; };
  canvas.onwheel = (e) => { e.preventDefault(); zoom = Math.min(1.6, Math.max(0.25, zoom * (1 + Math.sign(e.deltaY) * 0.08))); draw(); };
  el.replaceChildren(canvas);
  draw();
  return {
    draw,
    dispose() {
      scene.traverse((o) => { o.geometry?.dispose(); [].concat(o.material ?? []).forEach((m) => m.dispose()); });
      renderer.dispose(); renderer.forceContextLoss?.();
    },
  };
}
