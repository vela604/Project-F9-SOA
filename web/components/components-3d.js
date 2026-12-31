// Component showroom: auto-framed 3D stage, peer position bars and pinned comparison.
import { createComponentStage, summarizeComponentRecord } from '../../src/render/stages/component-stage.js';
import { COMPONENT_CATEGORIES, getComponentsByCategory } from '../../src/ui/components/registry.js';

const esc = (s) => String(s ?? '—').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const name = (t) => t.displayName ?? t.id;

/** All readable facts of a type as label -> text. */
function facts(t) {
  const out = new Map();
  for (const r of [...(t.frame ?? []), ...(t.derived ?? [])]) out.set(r.label, String(r.value ?? '—'));
  for (const p of t.parameterSchema ?? []) {
    const unit = p.unit ? ` ${p.unit}` : '';
    if (p.value !== undefined) out.set(p.label ?? p.key, `${p.value}${unit}`);
    else if (p.min !== undefined || p.max !== undefined) out.set(`${p.label ?? p.key} range`, `${p.min ?? ''} to ${p.max ?? 'open'}${unit}`);
  }
  return out;
}
const number = (text) => { const m = /^(-?[\d,]*\.?\d+)\s*(.*)$/.exec(text ?? ''); return m ? { v: Number(m[1].replace(/,/g, '')), unit: m[2] } : null; };

/** One track per numeric fact: a tick for every peer, a dot for the selected type. */
function position(t, peers) {
  const rows = [...facts(t)].map(([label, text]) => {
    const own = number(text);
    if (!own || own.v < 0) return null;
    const all = peers.map((p) => number(facts(p).get(label))).filter((x) => x && x.unit === own.unit && x.v >= 0);
    const max = Math.max(...all.map((x) => x.v));
    if (all.length < 2 || !max || all.every((x) => x.v === own.v)) return null;
    const x = (v) => `left:${v / max * 100}%`;
    return `<div class="pos"><span>${esc(label)}</span><b class="num">${esc(text)}</b><i>${all.map((a) => `<u style="${x(a.v)}"></u>`).join('')}<em style="${x(own.v)}"></em></i></div>`;
  }).filter(Boolean).slice(0, 6);
  return rows.length ? `<h3>Among ${peers.length} in this group</h3>${rows.join('')}<p class="soft">Scale starts at zero. Ticks are the others.</p>` : '';
}

export async function createBay() {
  const el = document.createElement('section');
  el.className = 'bay';
  el.innerHTML = `<div class="chips cats"></div><div class="chips items"></div>
    <div class="bay-grid"><div class="bay-view"><div class="frame"><canvas aria-label="3D model. Drag to rotate, pinch or scroll to zoom."></canvas>
      <div class="hud"><h2></h2><p class="soft"></p></div>
      <div class="tools">${[['spin', 'Spin'], ['wire', 'Wireframe'], ['grid', 'Grid'], ['deploy', 'Deploy'], ['reset', 'Fit']].map(([k, t]) => `<button data-tool="${k}">${t}</button>`).join('')}<button data-tool="full">Expand</button></div></div></div>
    <div class="detail"></div></div><div class="pins"></div>`;
  const $ = (s) => el.querySelector(s);
  let stage = null;
  try {
    const THREE = await import('https://cdn.jsdelivr.net/npm/three@0.170.0/build/three.module.js');
    stage = createComponentStage({ THREE, canvas: $('canvas'), reducedMotion: matchMedia('(prefers-reduced-motion:reduce)').matches, theme: { backdrop: 0xf0f4fb, floor: 0xdfe5ef } });
    if (!stage.getState().hasRenderer) throw new Error('no WebGL');
    new ResizeObserver(() => {
      const c = $('canvas');
      if (c.clientWidth && c.clientHeight) { stage.resize(c.clientWidth, c.clientHeight); stage.fitView(); }
    }).observe($('canvas'));
  } catch (err) {
    console.error(err);
    $('.frame').insertAdjacentHTML('beforeend', '<p class="warn fail">3D view could not start (needs WebGL and network). Specifications still work.</p>');
    stage = null;
  }

  let cats = [], cat = '', id = '', query = '', shown = '';
  const pins = new Map();
  function tools() {
    const s = stage?.getState();
    const on = s && { spin: s.autoSpin, wire: s.wireframe, grid: s.showGrid, deploy: s.deployDemo };
    el.querySelectorAll('[data-tool]').forEach((b) => {
      b.setAttribute('aria-pressed', Boolean(on?.[b.dataset.tool]));
      if (b.dataset.tool === 'deploy') b.hidden = !s?.deployEnabled;
    });
  }
  function compare() {
    const list = [...pins.values()];
    const maps = list.map(facts);
    const keys = [...new Set(maps.flatMap((m) => [...m.keys()]))];
    $('.pins').innerHTML = list.length ? `<h3>Pinned comparison</h3><div class="z-scroll"><table class="z-table"><tr><th></th>${list.map((t) => `<th>${esc(name(t))} <button data-unpin="${esc(t.id)}" aria-label="Unpin ${esc(name(t))}">✕</button></th>`).join('')}</tr>${keys.map((k) => `<tr><td>${esc(k)}</td>${maps.map((m) => `<td>${esc(m.get(k))}</td>`).join('')}</tr>`).join('')}</table></div>` : '';
  }
  function draw() {
    const all = getComponentsByCategory(cat);
    const list = all.filter((t) => `${name(t)} ${t.id}`.toLowerCase().includes(query));
    const t = list.find((x) => x.id === id) ?? list[0];
    id = t?.id ?? '';
    $('.cats').innerHTML = cats.map((c) => `<button data-cat="${c.id}" aria-pressed="${c.id === cat}">${esc(c.label)} <small>${getComponentsByCategory(c.id).length}</small></button>`).join('');
    $('.items').innerHTML = list.map((x) => `<button class="z-btn" data-id="${esc(x.id)}" aria-pressed="${x.id === id}">${esc(name(x))}</button>`).join('');
    $('.bay-grid').hidden = !t;
    if (!t) { $('.items').textContent = 'Nothing matches. Clear the filter.'; return; }
    $('.hud h2').textContent = name(t);
    $('.hud p').textContent = summarizeComponentRecord(t);
    const view = stage?.getState();
    stage?.setComponent(t);
    // Keep the user's camera when only values changed; frame anew for a different type.
    if (stage && shown !== t.id) stage.fitView();
    else if (view) { stage.fitView(); stage.zoomBy(view.radius / stage.getState().radius); }
    shown = t.id;
    const caps = Object.entries(t.capabilities ?? {}).filter(([, v]) => v).map(([k]) => `<span>${esc(k.replace(/([A-Z])/g, ' $1').toLowerCase())}</span>`).join('');
    $('.detail').innerHTML = `${t.description ? `<p>${esc(t.description)}</p>` : ''}<div class="caps">${caps}</div>
      <button class="z-btn" data-pin>${pins.has(t.id) ? 'Pinned' : 'Pin to compare'}</button>${position(t, all)}
      <details${all.length < 2 || !position(t, all) ? ' open' : ''}><summary>All specifications</summary><table class="z-table">${[...facts(t)].map(([k, v]) => `<tr><td>${esc(k)}</td><td>${esc(v)}</td></tr>`).join('')}</table></details>`;
    tools();
  }
  el.addEventListener('click', (e) => {
    const b = e.target.closest('button');
    if (!b) return;
    const d = b.dataset;
    if (d.cat) { cat = d.cat; id = ''; draw(); }
    else if (d.id) { id = d.id; draw(); }
    else if (d.unpin) { pins.delete(d.unpin); compare(); draw(); }
    else if ('pin' in d) {
      if (!pins.has(id) && pins.size === 3) { b.textContent = 'Unpin one first (limit 3)'; return; }
      pins.set(id, getComponentsByCategory(cat).find((t) => t.id === id)); compare(); b.textContent = 'Pinned';
    } else if (d.tool === 'full') {
      const on = $('.frame').classList.toggle('full'); b.textContent = on ? 'Close' : 'Expand';
    } else if (d.tool && stage) {
      const s = stage.getState();
      ({ spin: () => stage.setAutoSpin(!s.autoSpin), wire: () => stage.setWireframe(!s.wireframe), grid: () => stage.setShowGrid(!s.showGrid),
        deploy: () => stage.setDeployDemo(!s.deployDemo), reset: () => stage.fitView(true) })[d.tool]();
      tools();
    }
  });
  addEventListener('keydown', (e) => { if (e.key === 'Escape' && $('.frame').classList.contains('full')) $('[data-tool=full]').click(); });
  return {
    el,
    show(only, q = '') {
      cats = COMPONENT_CATEGORIES.filter((c) => !only || only.includes(c.id));
      if (!cats.some((c) => c.id === cat)) { cat = cats[0].id; id = ''; }
      query = q.trim().toLowerCase();
      draw();
    },
    refresh: draw,
  };
}
