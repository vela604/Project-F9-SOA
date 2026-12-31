// Flight data: saved snapshot slot, snapshot files, recorder export and the command log.
import { button, el, section } from '../../../src/ui/panels/dom.js';
import { frameName, isEarthFixed } from '../sim-honest.js';

const SLOT_KEY = 'f9soa.quicksave.simulation.v1';
const LOG_LIMIT = 8;

// Acks are collected from the first render onward and survive panel re-renders.
const logs = new WeakMap();

function commandLog(controller) {
  let log = logs.get(controller);
  if (!log) {
    log = [];
    logs.set(controller, log);
    controller.onCommandAcks((acks) => {
      log.unshift(...acks.map((ack) => ({ ...ack })).reverse());
      log.length = Math.min(log.length, LOG_LIMIT);
    });
  }
  return log;
}

/** What the exported columns mean, plus the HUD's own readings at the moment of export. */
function exportMeta(controller) {
  const ext = controller.getExtendedTelemetry();
  return {
    recorderAltitude: 'altitudeM is centre-of-mass geodetic altitude',
    recorderSpeed: 'speedMps is inertial speed',
    atExport: {
      timeS: controller.getUiState().timeS,
      baseAltitudeM: ext.baseAltitudeM,
      aglM: ext.aglM,
      speedFrame: frameName(),
      speedMps: isEarthFixed() ? ext.speedRelativeMps : ext.speedInertialMps,
    },
  };
}

function csvWithMeta(controller) {
  const meta = exportMeta(controller);
  const notes = [meta.recorderAltitude, meta.recorderSpeed,
    ...Object.entries(meta.atExport).map(([key, value]) => `at export ${key}: ${value}`)];
  return `${notes.map((note) => `# ${note}`).join('\n')}\n${controller.exportRecorderCSV({ includeUnits: true })}`;
}

const jsonWithMeta = (controller) => JSON.stringify(
  { meta: exportMeta(controller), ...JSON.parse(controller.exportRecorderJSON()) }, null, 2,
);

function download(doc, name, text, type) {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const anchor = doc.createElement('a');
  anchor.href = url;
  anchor.download = name;
  doc.body.append(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export const flightDataPanel = {
  id: 'flight-data',
  title: 'Flight data',
  icon: '',
  category: 'telemetry',
  defaultDock: 'right',
  defaultVisible: false,
  defaultOrder: 85,
  render(container, ctx) {
    const { controller } = ctx;
    const doc = container.ownerDocument;
    const log = commandLog(controller);
    const status = el(container, 'p', { class: 'ui-muted', role: 'status', text: 'Snapshots are deterministic.' });
    const say = (text) => { status.textContent = text; ctx.flash(text); };
    const guard = (label, action) => {
      try { say(action()); } catch (error) { say(`${label} failed: ${error.message}`); }
    };
    const load = (text) => {
      const result = controller.quickload(text);
      return `loaded tick ${result.tick}`;
    };
    const small = (label, onClick, extra = '') => button(container, label, onClick, `ui-button ui-small ${extra}`);
    const strip = (...nodes) => {
      const row = el(container, 'div', { class: 'ui-strip' });
      row.append(...nodes);
      return row;
    };

    const slot = section(container, 'Quicksave slot');
    const file = el(container, 'input', { type: 'file', accept: '.json,application/json', hidden: 'hidden' });
    file.addEventListener('change', async () => {
      const chosen = file.files?.[0];
      if (!chosen) return;
      const text = await chosen.text();
      guard('load', () => load(text));
      file.value = '';
    });
    slot.append(strip(
      small('Quicksave', () => guard('quicksave', () => {
        const text = controller.quicksave();
        localStorage.setItem(SLOT_KEY, text);
        return `saved at T+${controller.getUiState().timeS.toFixed(1)} s`;
      }), 'ui-primary'),
      small('Quickload', () => guard('quickload', () => {
        const text = localStorage.getItem(SLOT_KEY);
        if (!text) throw new Error('the slot is empty');
        return load(text);
      })),
      small('Save file', () => guard('save', () => {
        download(doc, 'zads-snapshot.json', controller.quicksave(), 'application/json');
        return 'snapshot downloaded';
      })),
      small('Open file', () => file.click()),
    ), file);

    const live = section(container, 'Live readings');
    const liveText = el(container, 'p', { class: 'ui-muted', text: '' });
    live.append(liveText);

    const recorder = section(container, 'Recorder');
    recorder.append(strip(
      small('CSV', () => guard('export', () => {
        download(doc, 'zads-telemetry.csv', csvWithMeta(controller), 'text/csv');
        return 'CSV downloaded';
      })),
      small('JSON', () => guard('export', () => {
        download(doc, 'zads-telemetry.json', jsonWithMeta(controller), 'application/json');
        return 'JSON downloaded';
      })),
      small('Clear', () => guard('clear', () => {
        controller.clearRecorder();
        return 'recorder cleared';
      }), 'ui-danger'),
    ));

    const commands = section(container, 'Command acknowledgements');
    const list = el(container, 'ol', { class: 'ack-log' });
    commands.append(list);
    container.append(slot, live, recorder, status, commands);

    let shown = '';
    function refresh() {
      const ext = controller.getExtendedTelemetry();
      const mps = isEarthFixed() ? ext.speedRelativeMps : ext.speedInertialMps;
      const summary = `Base altitude ${Math.round(ext.baseAltitudeM)} m · above pad ${Math.round(ext.aglM)} m · ${frameName()} speed ${mps.toFixed(1)} m/s`;
      if (liveText.textContent !== summary) liveText.textContent = summary;
      const signature = log.map((ack) => `${ack.type}:${ack.accepted}:${ack.reason ?? ''}`).join('|');
      if (signature === shown && list.childElementCount > 0) return;
      shown = signature;
      list.replaceChildren(...(log.length === 0
        ? [el(container, 'li', { class: 'ui-muted', text: 'No commands yet.' })]
        : log.map((ack) => {
          const item = el(container, 'li', { class: ack.accepted === false ? 'rejected' : '' });
          item.append(
            el(container, 'code', { text: ack.type ?? 'command' }),
            el(container, 'span', { text: ack.accepted === false ? `rejected · ${ack.reason ?? 'unknown'}` : 'accepted' }),
          );
          return item;
        })));
    }
    refresh();
    return refresh;
  },
};
