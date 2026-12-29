// Flight debrief and controls guide for Simulation Pro. No DOM work at import time.
import { formatAltitude, formatSpeed, mmss } from './sim-pro-hud.js';

const EVENT_STYLE = Object.freeze({
  liftoff: ['Liftoff', 'flight'], 'max-q': ['Max-Q', 'flight'], meco: ['MECO', 'flight'], apogee: ['Apogee', 'flight'],
  'entry-interface': ['Entry interface', 'flight'], separation: ['Stage separation', 'split'], 'fairing-split': ['Fairing', 'split'],
  'legs-deploy': ['Landing legs', 'split'], touchdown: ['Touchdown', 'good'], landed: ['Landing', 'good'],
  splashdown: ['Splashdown', 'lost'], crash: ['Vehicle lost', 'lost'],
});

/** Display events in seconds after liftoff; repeats within half a second (pairs of boosters or fairing halves) merge. */
export function flightEvents(events) {
  const liftoff = events.find((e) => e.type === 'liftoff');
  if (!liftoff) return [];
  const out = [];
  for (const e of events) {
    const style = EVENT_STYLE[e.type];
    if (!style) continue;
    let [label] = style;
    if (e.type === 'separation') {
      if (/^s[rl]-b$/.test(e.data?.stage ?? '')) label = 'Booster sep';
      else if (e.data?.stage === 'fairing') label = 'Fairing';
    }
    const timeS = e.timeS;
    if (out.some((o) => o.label === label && Math.abs(o.timeS - timeS) < 0.5)) continue;
    out.push({ id: `${e.type}-${e.tick ?? Math.round(timeS * 80)}`, type: e.type, kind: style[1], label, timeS, t: timeS - liftoff.timeS });
  }
  return out;
}

const speedText = (mps, unit) => `${formatSpeed(mps, unit)} ${unit}`;
const altText = (m) => formatAltitude(m).join(' ');
const orbitText = (m) => (Number.isFinite(m) ? `${(m / 1000).toFixed(1)} km` : '–');

/** Label/value rows in the person's chosen unit and frame of reference. */
export function debriefRows(r) {
  const earth = r.frame === 'earth';
  return [
    ['Flight duration', `T+${mmss(r.durationS)}`],
    ['Peak base altitude', altText(r.peakAltitudeM)],
    [`Peak speed (${earth ? 'Earth' : 'inertial'} frame)`, speedText(earth ? r.peakSpeedEarthMps : r.peakSpeedInertialMps, r.unit)],
    ['Apogee × perigee, live', `${orbitText(r.apogeeM)} × ${r.perigeeM < 0 ? 'below ground' : orbitText(r.perigeeM)}`],
    ['Highest apogee', orbitText(r.peakApogeeM)],
    ['Downrange', `${(r.downrangeM / 1000).toFixed(1)} km`],
    ['Max-Q (peak dynamic pressure)', `${(r.maxQPa / 1000).toFixed(1)} kPa`],
    ['Peak G-force from thrust', `${r.peakG.toFixed(2)} g`],
    ['Propellant used, all stages', `${(r.propellantUsedKg / 1000).toFixed(1)} t (${r.propellantUsedPct.toFixed(1)}%)`],
  ];
}

export function debriefText(r) {
  return [
    `ZADS Simulation Pro: ${r.vehicle}, ${r.mission}`,
    `Status: ${r.status}`,
    ...debriefRows(r).map(([a, b]) => `${a}: ${b}`),
    '',
    'Event log',
    ...(r.events.length ? r.events.map((e) => `T+${mmss(Math.max(0, e.t))}  ${e.label}`) : ['No flight events yet']),
  ].join('\n');
}

const KEYS = Object.freeze([
  [['Space'], 'Launch or pause'], [['R'], 'Reset on pad'], [['1', '4'], 'Number of screens'], [['E'], 'Frame of reference'],
  [['U'], 'Next speed unit'], [['D'], 'Flight debrief'], [['F'], 'Fullscreen on or off'], [['H'], 'Hide or show controls'],
  [['P'], 'Replay the last 15 s'], [['Shift', 'R'], 'Replay the last 15 s'], [['Esc'], 'Close, or return to live'],
]);
const CUES = Object.freeze([
  ['Drag the 3D view', 'Orbit the camera'], ['Scroll or pinch', 'Zoom'], ['Drag the bottom arc', 'Look back along the timeline'],
  ['Double-click the arc', 'Hold that moment until you press Live'], ['Sound', 'One screen at a time plays audio'],
  ['While replaying', 'Space plays or pauses the clip'],
]);

export function createReportDialog(root, { getReport, status }) {
  const doc = root.ownerDocument;
  const node = (parent, tag, className = '', text = '') => {
    const n = doc.createElement(tag);
    if (className) n.className = className;
    if (text) n.textContent = text;
    parent.append(n);
    return n;
  };
  const dialog = node(root, 'dialog', 'pp-dialog');
  const head = node(dialog, 'header', 'pp-dialog-head');
  const heading = node(head, 'h2');
  const chip = node(head, 'span', 'pp-chip');
  const body = node(dialog, 'div', 'pp-dialog-body');
  const foot = node(dialog, 'div', 'pp-foot');
  const said = node(foot, 'span', 'pp-said');
  said.setAttribute('role', 'status');
  const action = (text, fn, primary = false) => {
    const b = node(foot, 'button', `pp-btn${primary ? ' pp-primary' : ''}`, text);
    b.type = 'button';
    b.addEventListener('click', fn);
    return b;
  };
  const say = (message) => { said.textContent = message; status(message); };
  let report = null;

  async function copy() {
    const text = debriefText(report);
    try {
      await globalThis.navigator.clipboard.writeText(text);
      say('Summary copied');
    } catch {
      // Plain http has no async clipboard.
      const area = node(dialog, 'textarea');
      area.value = text;
      area.select();
      const ok = doc.execCommand?.('copy');
      area.remove();
      say(ok ? 'Summary copied' : 'Copy is blocked in this browser');
    }
  }
  function download() {
    const url = globalThis.URL.createObjectURL(new globalThis.Blob([JSON.stringify({ schema: 'zads.debrief.v1', exportedAt: new Date().toISOString(), ...report }, null, 2)], { type: 'application/json' }));
    const link = node(dialog, 'a');
    link.href = url;
    link.download = `zads-debrief-${report.vehicleId}-t${Math.round(report.durationS)}.json`;
    link.click();
    link.remove();
    globalThis.setTimeout(() => globalThis.URL.revokeObjectURL(url), 1000);
    say('Debrief file saved');
  }
  const copyBtn = action('Copy summary', copy, true);
  const jsonBtn = action('Export JSON', download);
  action('Close', () => dialog.close());
  dialog.addEventListener('click', (e) => { if (e.target === dialog) dialog.close(); });

  function open(title, debrief) {
    if (dialog.open) dialog.close();
    heading.textContent = title;
    said.textContent = '';
    body.replaceChildren();
    chip.hidden = copyBtn.hidden = jsonBtn.hidden = !debrief;
    dialog.classList.toggle('pp-dialog-wide', !debrief);
    dialog.showModal();
  }
  return {
    get isOpen() { return dialog.open; },
    close: () => dialog.close(),
    showDebrief() {
      report = getReport();
      open('Flight debrief', true);
      chip.textContent = report.status;
      chip.dataset.kind = report.status === 'Vehicle lost' ? 'lost' : report.status === 'Landed' ? 'good' : 'flight';
      node(body, 'p', 'soft', `${report.vehicle}, ${report.mission}`);
      const list = node(body, 'dl', 'pp-rows');
      for (const [label, value] of debriefRows(report)) { node(list, 'dt', '', label); node(list, 'dd', '', value); }
      node(body, 'h3', '', 'Event log');
      if (!report.events.length) node(body, 'p', 'soft', 'No flight events yet. Press Launch to start the log.');
      const log = node(body, 'ol', 'pp-log');
      for (const e of report.events) {
        const item = node(log, 'li');
        node(item, 'span', 'num', `T+${mmss(Math.max(0, e.t))}`);
        node(item, 'span', 'pp-chip', e.label).dataset.kind = e.kind;
      }
    },
    showGuide() {
      open('Controls', false);
      const keys = node(body, 'dl', 'pp-keys');
      for (const [caps, what] of KEYS) {
        const term = node(keys, 'dt');
        caps.forEach((cap, i) => {
          if (i) node(term, 'span', 'soft', caps[0] === 'Shift' ? '+' : 'to');
          node(term, 'kbd', '', cap);
        });
        node(keys, 'dd', '', what);
      }
      node(body, 'h3', '', 'Mouse and touch');
      const cues = node(body, 'dl', 'pp-keys pp-cues');
      for (const [cue, what] of CUES) { node(cues, 'dt', '', cue); node(cues, 'dd', '', what); }
    },
  };
}
