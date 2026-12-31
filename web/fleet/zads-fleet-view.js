// Inspect views: part focus, opened-up (exploded) layout and payload models. Visual only.
import { payloadModel } from './zads-payload-models.js';
/** Shared three-quarter angle so front and back fins and legs stay visible. */
export const YAW = 0.44;
const calm = () => matchMedia('(prefers-reduced-motion: reduce)').matches;
export function tween(ms, step) {
  let id, t0;
  const run = (now) => { t0 ??= now; const u = calm() ? 1 : Math.min(1, (now - t0) / ms); step(1 - (1 - u) ** 3); if (u < 1) id = requestAnimationFrame(run); };
  id = requestAnimationFrame(run);
  return () => cancelAnimationFrame(id);
}

/** Opened-up layout: whole stages lift apart. {id: [dx, dz, outward push]} in metres. */
export function offsets(parts) {
  return Object.fromEntries(parts.map((p) => {
    const booster = Math.abs(p.x) > 3;
    let tier = /payload|fairing/.test(p.kind) ? 3 : ['interstage', 'gridfin', 'nosecone'].includes(p.kind) ? 1 : /s2/.test(p.stage) ? 2 : 0;
    if (booster) tier = ['fairing', 'nosecone', 'gridfin'].includes(p.kind) ? 0.65 : 0;
    let dx = booster ? Math.sign(p.x) * 5.8 : 0, dz = tier * 6;
    if (p.kind === 'engine') dz -= 3;
    if (p.kind === 'fairing' && !booster) dx = /a$/.test(p.id) ? -3.2 : 3.2;
    return [p.id, [dx, dz, p.kind === 'gridfin' ? 1.5 : p.kind === 'legs' ? 3 : 0]];
  }));
}

let lastPose = null;
export async function mount3D(el, assembly, { parts, selected, explode, onPick }) {
  const [THREE, mesh] = await Promise.all([import('three'), import('../../src/render/models/vehicle-mesh.js')]);
  const canvas = document.createElement('canvas');
  canvas.className = 'gl';
  const renderer = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: true });
  renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
  const scene = new THREE.Scene(), camera = new THREE.PerspectiveCamera(28, 1, 0.1, 3000), turn = new THREE.Group();
  const rig = mesh.buildVehicleMesh(assembly, { THREE, detailLevel: 'medium', segments: 32, textureSize: 256 });
  rig.group.rotation.x = -Math.PI / 2;
  turn.add(rig.group); scene.add(turn);
  scene.add(new THREE.HemisphereLight(0xffffff, 0x59616f, 2.2));
  const sun = new THREE.DirectionalLight(0xffffff, 2.4); sun.position.set(40, 80, 60); scene.add(sun);

  const nodes = [];
  rig.group.traverse((o) => { if (o.userData.partId && o.name === o.userData.partId) nodes.push(o); });
  for (const n of nodes) if (n.userData.partKind === 'payload') {
    const p = parts.find((q) => q.id === n.name);
    n.traverse((o) => o.geometry?.dispose());
    n.clear();
    n.add(payloadModel(THREE, p.model, p.radius, p.length));
  }
  turn.updateMatrixWorld(true);
  const gap = offsets(parts);
  const legs = [];
  rig.group.traverse((o) => { if (/-leg-azimuth-\d+$/.test(o.name)) legs.push({ o, at: o.position.clone(), out: new THREE.Vector3(o.position.x, o.position.y, 0).normalize() }); });
  let split = 0;
  const home = new Map(nodes.map((n) => {
    const c = rig.group.worldToLocal(new THREE.Box3().setFromObject(n).getCenter(new THREE.Vector3()));
    const [dx, dz, push] = gap[n.name] ?? [0, 0, 0];
    const by = new THREE.Vector3(dx, 0, dz);
    let tip = null;
    if (n.userData.partKind === 'gridfin') by.add(new THREE.Vector3(c.x, c.y, 0).setLength(push));
    if (n.userData.partKind === 'fairing' && Math.abs(n.position.x) < 3) {
      const side = new THREE.Vector3(1, 0, 0).applyQuaternion(n.quaternion);
      if (/a$/.test(n.name)) split = Math.atan2(side.y, side.x);
      by.set(side.x * 3.2, side.y * 3.2, dz);
      tip = new THREE.Vector3(-side.y, side.x, 0);
    }
    return [n, { at: n.position.clone(), quat: n.quaternion.clone(), by, tip }];
  }));
  turn.rotation.y = Math.PI - split;
  turn.updateMatrixWorld(true);
  const chosen = nodes.find((n) => n.name === selected);
  const ghost = new THREE.MeshStandardMaterial({ color: 0x8fa3c8, transparent: true, opacity: 0.13, depthWrite: false });
  if (chosen) {
    const keep = new Set();
    chosen.traverse((o) => keep.add(o));
    rig.group.traverse((o) => { if (o.isMesh && !keep.has(o)) { o.userData.solid = o.material; o.material = ghost; } });
  }

  let zoom = 1, t = lastPose?.t ?? 0, pose = lastPose, stop = () => {};
  const goal = () => {
    const b = new THREE.Box3().setFromObject(chosen ?? turn), s = b.getSize(new THREE.Vector3()), c = b.getCenter(new THREE.Vector3());
    const half = Math.tan((camera.fov * Math.PI) / 360), wide = Math.max(s.x, s.z);
    return { x: c.x, y: c.y, z: c.z, d: Math.max(s.y / 2 / half, wide / 2 / half / camera.aspect, 2) * (chosen ? 1.45 : 1.3) + wide / 2 };
  };
  const draw = () => {
    const w = el.clientWidth, h = el.clientHeight;
    if (!w || !h || !pose) return;
    renderer.setSize(w, h, false);
    camera.aspect = w / h; camera.updateProjectionMatrix();
    camera.position.set(pose.x, pose.y, pose.z + pose.d * zoom); camera.lookAt(pose.x, pose.y, pose.z);
    renderer.render(scene, camera);
  };
  const go = (open) => {
    stop();
    camera.aspect = el.clientWidth / el.clientHeight || 1;
    const from = pose, t0 = t, t1 = open ? 1 : 0;
    stop = tween(650, (u) => {
      t = t0 + (t1 - t0) * u;
      for (const [n, h] of home) {
        n.position.copy(h.at).addScaledVector(h.by, t);
        if (h.tip) n.quaternion.copy(h.quat).premultiply(new THREE.Quaternion().setFromAxisAngle(h.tip, 0.14 * t));
      }
      for (const l of legs) l.o.position.copy(l.at).addScaledVector(l.out, 3 * t);
      turn.updateMatrixWorld(true);
      const g = goal();
      pose = from ? Object.fromEntries(Object.keys(g).map((k) => [k, from[k] + (g[k] - from[k]) * u])) : g;
      lastPose = { ...pose, t };
      draw();
    });
  };
  let px = null, moved = 0;
  canvas.onpointerdown = (e) => { px = e.clientX; moved = 0; canvas.setPointerCapture(e.pointerId); };
  canvas.onpointermove = (e) => { if (px === null) return; moved += Math.abs(e.clientX - px); turn.rotation.y += (e.clientX - px) * 0.01; px = e.clientX; draw(); };
  canvas.onpointercancel = () => { px = null; };
  canvas.onpointerup = (e) => {
    px = null;
    if (moved > 5) return;
    const b = canvas.getBoundingClientRect(), ray = new THREE.Raycaster();
    ray.setFromCamera(new THREE.Vector2((e.clientX - b.left) / b.width * 2 - 1, 1 - (e.clientY - b.top) / b.height * 2), camera);
    for (const hit of ray.intersectObject(rig.group, true)) {
      let o = hit.object;
      while (o && !home.has(o)) o = o.parent;
      if (o) return onPick(o.name);
    }
  };
  canvas.onwheel = (e) => { e.preventDefault(); zoom = Math.min(2, Math.max(0.35, zoom * (1 + Math.sign(e.deltaY) * 0.08))); draw(); };
  el.prepend(canvas);
  el.querySelector('p')?.remove();
  go(explode);
  return {
    draw, setExplode: go,
    dispose() {
      stop();
      scene.traverse((o) => { o.geometry?.dispose(); [].concat(o.userData.solid ?? o.material ?? []).forEach((m) => m.dispose()); });
      ghost.dispose(); renderer.dispose(); renderer.forceContextLoss?.();
    },
  };
}
