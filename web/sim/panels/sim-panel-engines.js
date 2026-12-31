// Engine cluster instrument: the real basal layout, one engine per disc. Select an engine to
// ignite, cut, throttle or gimbal it alone. Every command goes through the mission controller.
import { el, button } from '../../../src/ui/panels/dom.js';

const SVG_NS = 'http://www.w3.org/2000/svg';
const DEG = Math.PI / 180;
const VIEW = 100;

function svg(doc, tag, attrs = {}) {
  const node = doc.createElementNS(SVG_NS, tag);
  for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, value);
  return node;
}

/**
 * One disc group per first-stage core, so Falcon Heavy's 27 engines stay tappable.
 * A single core keeps the snapshot's own normalised layout; three cores sit in a triangle.
 */
function coreLayout(engines) {
  const byStage = new Map();
  for (const engine of engines) {
    const key = engine.stage ?? '';
    if (!byStage.has(key)) byStage.set(key, []);
    byStage.get(key).push(engine);
  }
  const groups = [...byStage.values()];
  if (groups.length !== 3) {
    const radius = engines.length > 12 ? 9 : engines.length > 1 ? 15 : 34;
    return [{ x: 0, y: 0, engines: engines.map((engine) => ({ engine, x: engine.nx * 90, y: -engine.ny * 90, radius })) }];
  }
  const mean = (list, key) => list.reduce((sum, item) => sum + item[key], 0) / list.length;
  groups.sort((a, b) => mean(a, 'nx') - mean(b, 'nx'));
  const slots = [[-102, 88], [0, -88], [102, 88]];
  return groups.map((list, index) => {
    const [x, y] = slots[index];
    const cx = mean(list, 'nx');
    const cy = mean(list, 'ny');
    const reach = Math.max(...list.map((engine) => Math.hypot(engine.nx - cx, engine.ny - cy))) || 1;
    return {
      x,
      y,
      engines: list.map((engine) => ({
        engine, x: x + ((engine.nx - cx) / reach) * 72, y: y - ((engine.ny - cy) / reach) * 72, radius: 16,
      })),
    };
  });
}

export const engineClusterPanel = {
  id: 'engine-cluster',
  title: 'Engine cluster',
  icon: '',
  category: 'flight',
  defaultDock: 'left',
  defaultVisible: false,
  defaultOrder: 12,
  render(container, ctx) {
    const { controller } = ctx;
    const doc = container.ownerDocument;
    let selected = null;
    let signature = '';
    let discs = new Map();

    const map = svg(doc, 'svg', {
      class: 'eng-map', viewBox: `${-VIEW} ${-VIEW} ${VIEW * 2} ${VIEW * 2}`, role: 'group', 'aria-label': 'Engine layout, seen from below',
    });
    container.append(map);

    const summary = el(container, 'dl', { class: 'eng-summary' });
    const stat = (label) => {
      const value = el(container, 'dd', { text: '—' });
      const wrap = el(container, 'div');
      wrap.append(el(container, 'dt', { text: label }), value);
      summary.append(wrap);
      return value;
    };
    const lit = stat('Lit');
    const thrust = stat('Thrust');
    const level = stat('Of rated');
    container.append(summary);

    const card = el(container, 'div', { class: 'eng-card' });
    const name = el(container, 'b', { class: 'eng-name', text: 'All engines on this body' });
    const detail = el(container, 'span', { class: 'eng-detail', text: 'Tap an engine to command it alone.' });
    const target = () => (selected ? { engineId: selected } : {});
    const run = (label, action) => {
      try { action(); ctx.flash(`${label} · ${selected ?? 'all engines'}${controller.paused ? ' · queued' : ''}`); } catch (error) { ctx.flash(`${label} failed: ${error.message}`); }
    };
    const throttle = el(container, 'input', { type: 'range', min: '0', max: '100', step: '1', value: '100', 'aria-label': 'Selected engine throttle' });
    const throttleOut = el(container, 'output', { text: '100%' });
    throttle.addEventListener('input', () => {
      throttleOut.textContent = `${throttle.value}%`;
      try { controller.setThrottle(Number(throttle.value) / 100, target()); } catch (error) { ctx.flash(`throttle failed: ${error.message}`); }
    });
    const throttleRow = el(container, 'label', { class: 'eng-throttle' });
    throttleRow.append(el(container, 'span', { text: 'Throttle' }), throttle, throttleOut);

    const actions = el(container, 'div', { class: 'ui-strip' });
    actions.append(
      button(container, 'Ignite', () => run('ignite', () => controller.ignite({ ...target(), throttle: Math.max(0.01, Number(throttle.value) / 100) })), 'ui-button ui-primary'),
      button(container, 'Cut', () => run('cutoff', () => controller.shutdown(target())), 'ui-button ui-danger'),
      button(container, 'Select all', () => { selected = null; signature = ''; refresh(); }, 'ui-button'),
    );

    const gimbal = el(container, 'div', { class: 'eng-gimbal' });
    const axis = (label) => {
      const input = el(container, 'input', { type: 'range', min: '-10', max: '10', step: '0.5', value: '0', 'aria-label': `Selected engine gimbal ${label}` });
      const out = el(container, 'output', { text: '0.0°' });
      const row = el(container, 'label', { class: 'eng-throttle' });
      row.append(el(container, 'span', { text: label }), input, out);
      gimbal.append(row);
      return { input, out };
    };
    const pitch = axis('Pitch');
    const yaw = axis('Yaw');
    const applyGimbal = () => {
      pitch.out.textContent = `${Number(pitch.input.value).toFixed(1)}°`;
      yaw.out.textContent = `${Number(yaw.input.value).toFixed(1)}°`;
      try { controller.setGimbal(Number(pitch.input.value) * DEG, Number(yaw.input.value) * DEG, target()); } catch (error) { ctx.flash(`gimbal failed: ${error.message}`); }
    };
    pitch.input.addEventListener('input', applyGimbal);
    yaw.input.addEventListener('input', applyGimbal);
    gimbal.append(button(container, 'Center gimbal', () => {
      pitch.input.value = '0';
      yaw.input.value = '0';
      applyGimbal();
    }, 'ui-button ui-small'));

    const fold = el(container, 'details', { class: 'eng-fold' });
    fold.append(el(container, 'summary', { text: 'Gimbal trim' }), gimbal);
    card.append(name, detail, throttleRow, actions, fold);
    container.append(card);

    function rebuild(engines) {
      discs = new Map();
      map.replaceChildren();
      const cores = coreLayout(engines);
      const triple = cores.length > 1;
      map.setAttribute('viewBox', triple ? '-200 -188 400 376' : `${-VIEW} ${-VIEW} ${VIEW * 2} ${VIEW * 2}`);
      map.classList.toggle('triple', triple);
      for (const core of cores) {
        map.append(svg(doc, 'circle', { class: 'eng-skirt', cx: core.x, cy: core.y, r: 96 }));
      }
      for (const { engine, x, y, radius } of cores.flatMap((core) => core.engines)) {
        const group = svg(doc, 'g', { class: 'eng', tabindex: '0', role: 'button', transform: `translate(${x} ${y})` });
        const title = svg(doc, 'title');
        title.textContent = engine.id;
        const bell = svg(doc, 'circle', { class: 'eng-bell', r: radius });
        const plume = svg(doc, 'circle', { class: 'eng-fire', r: radius * 0.62 });
        // Short number from the engine id, so a disc can be matched to its name below.
        const label = svg(doc, 'text', { class: 'eng-tag', y: radius * 0.3, 'font-size': radius * 0.85 });
        label.textContent = /cent(re|er)|core-eng-c/i.test(engine.id) ? 'C' : String(Number(engine.id.match(/(\d+)$/)?.[1] ?? '') || '');
        group.append(title, bell, plume, label);
        const pick = () => { selected = selected === engine.id ? null : engine.id; refresh(); };
        group.addEventListener('click', pick);
        group.addEventListener('keydown', (event) => {
          if (event.key !== 'Enter' && event.key !== ' ') return;
          event.preventDefault();
          pick();
        });
        map.append(group);
        discs.set(engine.id, { group, plume });
      }
    }

    function refresh() {
      const snapshot = controller.getEngineBasalSnapshot();
      const engines = snapshot.engines;
      const next = `${snapshot.bodyId}|${engines.map((engine) => engine.id).join(',')}`;
      if (next !== signature) {
        signature = next;
        if (!engines.some((engine) => engine.id === selected)) selected = null;
        rebuild(engines);
      }
      for (const engine of engines) {
        const disc = discs.get(engine.id);
        disc.plume.style.opacity = engine.ignited ? String(0.35 + 0.65 * engine.brightness) : '0';
        disc.group.classList.toggle('selected', engine.id === selected);
        disc.group.setAttribute('aria-pressed', String(engine.id === selected));
        disc.group.setAttribute('aria-label', `${engine.id}, ${engine.phase}`);
      }
      const max = snapshot.ignitedMaxThrustN;
      lit.textContent = `${snapshot.ignitedCount}/${snapshot.totalCount}`;
      thrust.textContent = `${Math.round(snapshot.ignitedActualThrustN / 1000).toLocaleString('en-US')} kN`;
      level.textContent = max > 0 ? `${Math.round((snapshot.ignitedActualThrustN / max) * 100)}%` : '—';
      const one = engines.find((engine) => engine.id === selected);
      name.textContent = one ? one.id : 'All engines on this body';
      detail.textContent = one
        ? `${one.phase} · ${Math.round(one.actualThrustN / 1000).toLocaleString('en-US')} of ${Math.round(one.maxThrustN / 1000).toLocaleString('en-US')} kN`
        : 'Tap an engine to command it alone.';
    }

    refresh();
    return refresh;
  },
};
