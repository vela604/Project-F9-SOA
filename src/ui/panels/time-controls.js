/**
 * S18 Time panel: play/pause, stepping, time scale, fast-forward and snapshots.
 */

import { TIME_SCALES } from '../controller.js';
import { badge, button, buttonStrip, el, section, select } from './dom.js';

const STOP_EVENTS = [
  'None', 'liftoff', 'max-q', 'meco', 'apogee', 'staging-conditions', 'touchdown', 'landed', 'crash',
];

export const timeControlsPanel = {
  id: 'time',
  title: 'Time & Snapshots',
  icon: '⏱',
  category: 'time',
  defaultDock: 'right',
  defaultVisible: true,
  defaultCollapsed: false,
  defaultOrder: 40,
  render(container, ctx) {
    const controller = ctx.controller;
    const clock = el(container, 'div', { class: 'ui-clock' });
    clock.append(el(container, 'span', { text: 'T+' }), el(container, 'b', { text: '0.000 s' }));
    const tickOut = el(container, 'div', { class: 'ui-muted', text: 'tick 0' });
    container.append(clock, tickOut);

    const playBtn = button(container, controller.paused ? 'PLAY' : 'PAUSE', () => {
      controller.togglePause();
      playBtn.textContent = controller.paused ? 'PLAY' : 'PAUSE';
      playBtn.classList.toggle('ui-primary', !controller.paused);
    }, 'ui-button ui-primary');
    container.append(playBtn);
    container.append(buttonStrip(container, [
      { label: '+1 Tick', onClick: () => controller.stepOnce() },
    ]));

    const scaleStrip = section(container, 'Time scale');
    for (const scale of TIME_SCALES) {
      const btn = button(scaleStrip, `${scale}×`, () => {
        controller.setTimeScale(scale);
        for (const other of scaleStrip.querySelectorAll('button')) other.classList.toggle('active', other === btn);
      }, 'ui-button ui-small');
      if (scale === 1) btn.classList.add('active');
      scaleStrip.append(btn);
    }
    container.append(scaleStrip);

    const ff = section(container, 'Fast-forward');
    const stop = select(ff, {
      label: 'Stop on event',
      options: STOP_EVENTS.map((name) => ({ value: name, label: name })),
      value: 'None',
    });
    const progress = el(ff, 'div', { class: 'ui-muted', text: '' });
    const run = async (seconds) => {
      const selected = stop.select.value;
      progress.textContent = `running +${seconds}s…`;
      playBtn.textContent = 'PAUSE';
      const result = await controller.runFastForward({
        seconds,
        stopOnEvent: selected === 'None' ? null : selected,
      });
      progress.textContent = `+${seconds}s → ${result.ticksRun} ticks (${result.stoppedBy})`;
    };
    ff.append(buttonStrip(ff, [10, 30, 60].map((seconds) => ({
      label: `+${seconds}s`,
      onClick: () => { void run(seconds); },
    }))), stop.wrap, progress);
    container.append(ff);

    const snapshots = section(container, 'Snapshots');
    let saved = '';
    const area = el(snapshots, 'textarea', {
      class: 'ui-json',
      rows: 4,
      placeholder: 'quicksave JSON appears here',
      spellcheck: 'false',
    });
    const save = button(snapshots, 'QUICKSAVE', () => {
      saved = controller.quicksave();
      area.value = saved;
    }, 'ui-button ui-small');
    const load = button(snapshots, 'QUICKLOAD', () => {
      const text = area.value.trim() || saved;
      if (!text) return;
      try {
        const result = controller.quickload(text);
        progress.textContent = `loaded tick ${result.tick} · ${result.hash}`;
      } catch (error) {
        progress.textContent = `load failed: ${error.message}`;
      }
    }, 'ui-button ui-small ui-warn');
    snapshots.append(area, buttonStrip(snapshots, [{ label: 'COPY JSON', onClick: () => {
      if (area.value && navigator.clipboard) void navigator.clipboard.writeText(area.value);
    } }, { label: 'CLEAR', onClick: () => { area.value = ''; } }]));
    snapshots.append(save, load);
    container.append(snapshots);
    container.append(badge(container, 'deterministic · no wall clock in sim', 'accent'));

    return () => {
      const state = controller.getUiState();
      clock.lastChild.textContent = `${state.timeS.toFixed(3)} s`;
      tickOut.textContent = `tick ${state.tick} · ${state.timeScale}× · ${state.paused ? 'paused' : 'running'}`;
    };
  },
};

export default timeControlsPanel;
