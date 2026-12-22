/**
 * S18 Time panel: play/pause, stepping, time scale, fast-forward and snapshots.
 */

import { TIME_SCALES } from '../controller.js';
import { badge, button, buttonStrip, checkbox, el, section, select } from './dom.js';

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
    const secondsField = el(ff, 'label', { class: 'ui-field ui-ff-seconds' });
    secondsField.append(el(ff, 'span', { text: 'Seconds' }));
    const secondsInput = el(ff, 'input', {
      type: 'number',
      min: '1',
      max: '86400',
      step: '10',
      value: '120',
      'aria-label': 'Fast-forward seconds',
    });
    secondsField.append(secondsInput);

    const progress = el(ff, 'div', { class: 'ui-muted', text: '' });
    const progressWrap = el(ff, 'div', { class: 'ui-ff-progress' });
    const progressFill = el(progressWrap, 'div', { class: 'ui-ff-progress-fill' });
    progressWrap.append(progressFill);
    const progressLabel = el(ff, 'div', {
      class: 'ui-muted ui-ff-progress-label',
      text: '0% → 100% · 0.0 / 120.0 s',
    });

    const updateProgress = (info) => {
      if (!info) return;
      const pct = Math.max(0, Math.min(100, Math.round((info.fraction ?? 0) * 100)));
      progressFill.style.width = `${pct}%`;
      progressLabel.textContent = `${pct}% → 100% · ${Number(info.elapsedS ?? 0).toFixed(1)} / ${Number(info.targetS ?? 0).toFixed(1)} s`;
    };

    const secondsFromInput = () => {
      const parsed = Number(secondsInput.value);
      if (!Number.isFinite(parsed) || parsed <= 0) return 120;
      return Math.min(86400, Math.max(1, parsed));
    };

    const run = async (requestedSeconds) => {
      const seconds = Number.isFinite(Number(requestedSeconds)) && Number(requestedSeconds) > 0
        ? Number(requestedSeconds)
        : secondsFromInput();
      const selected = stop.select.value;
      progress.textContent = `running +${seconds}s…`;
      try {
        const result = await controller.runFastForward({
          seconds,
          stopOnEvent: selected === 'None' ? null : selected,
          autoPlanetView: Boolean(autoPlanet.input.checked),
          onProgress: (info) => { updateProgress(info); },
        });
        if (result.stoppedBy === 'busy') {
          progress.textContent = 'fast-forward already running (busy)';
          return result;
        }
        progress.textContent = `+${seconds}s → ${result.ticksRun} ticks (${result.stoppedBy})`;
        return result;
      } catch (error) {
        progress.textContent = `fast-forward failed: ${error.message}`;
        return null;
      }
    };

    const controls = el(ff, 'div', { class: 'ui-row ui-ff-controls' });
    const runBtn = button(controls, '⏩ RUN', () => { void run(); }, 'ui-button ui-primary');
    const stopBtn = button(controls, '⏹ STOP', () => {
      controller.cancelFastForward();
      progress.textContent = 'cancelling…';
    }, 'ui-button ui-danger');
    stopBtn.style.display = 'none';
    controls.append(runBtn, stopBtn);

    const presets = [
      { label: '+10s', seconds: 10 },
      { label: '+30s', seconds: 30 },
      { label: '+60s', seconds: 60 },
      { label: '+5m', seconds: 300 },
      { label: '+30m', seconds: 1800 },
      { label: '+1 Orbit', seconds: 5400 },
    ];
    const presetStrip = buttonStrip(ff, presets.map(({ label, seconds }) => ({
      label,
      className: 'ui-button ui-small',
      onClick: () => {
        secondsInput.value = String(seconds);
        void run(seconds);
      },
    })));

    const autoPlanet = checkbox(ff, { label: 'Auto Planet View', checked: true });
    const stop = select(ff, {
      label: 'Stop on event',
      options: STOP_EVENTS.map((name) => ({ value: name, label: name })),
      value: 'None',
    });

    ff.append(secondsField, controls, presetStrip, autoPlanet.wrap, stop.wrap, progressWrap, progressLabel, progress);
    updateProgress(controller.getUiState().fastForwardProgress ?? { fraction: 0, elapsedS: 0, targetS: 120 });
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
      playBtn.textContent = state.paused ? 'PLAY' : 'PAUSE';
      stopBtn.style.display = state.fastForwarding ? 'inline-flex' : 'none';
      if (state.fastForwardProgress) updateProgress(state.fastForwardProgress);
    };
  },
};

export default timeControlsPanel;
