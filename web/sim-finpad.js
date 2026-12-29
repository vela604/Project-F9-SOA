// Grid fin aero pad: one 2-axis surface for pitch and yaw, with four fins around it that turn with
// the command. It drives the shell's own (hidden) sliders, so deploy, auto-stable and the
// controller wiring stay exactly as the stock station has them.

const LIMIT_DEG = 20;
const DOUBLE_TAP_MS = 320;
const SYNC_MS = 100;
const TRAVEL = 34;
const SVG_NS = 'http://www.w3.org/2000/svg';

const clamp = (value) => Math.min(LIMIT_DEG, Math.max(-LIMIT_DEG, Math.round(value * 2) / 2));
const signed = (value) => `${value < 0 ? '−' : '+'}${Math.abs(value).toFixed(1)}°`;

function svg(tag, attrs = {}) {
  const node = document.createElementNS(SVG_NS, tag);
  for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, value);
  return node;
}

/** A small lattice panel, seen from above, lying along the pad edge it sits on. */
function fin(x, y, upright) {
  const place = svg('g', { transform: `translate(${x} ${y}) rotate(${upright ? 90 : 0})` });
  const turn = svg('g', { class: 'fin-blade' });
  turn.append(
    svg('rect', { x: -14, y: -5, width: 28, height: 10, rx: 1.5 }),
    svg('path', { d: 'M-14 5L-4 -5M-9 5L1 -5M1 5L11 -5M-4 5L6 -5M6 5L14 -3M-14 -3L-6 5M-9 -5L1 5M1 -5L11 5M-4 -5L6 5M6 -5L14 3' }),
  );
  place.append(turn);
  return { place, turn };
}

export function mountFinPad({ root, controller }) {
  const q = (selector) => root.querySelector(selector);
  const station = q('.cr-deck-station.fins');
  const body = q('.cr-fins-body');
  const pitchInput = q('.cr-fin-pitch');
  const yawInput = q('.cr-fin-yaw');
  if (!station || !body || !pitchInput || !yawInput) return;
  station.classList.add('has-pad');

  const pad = document.createElement('div');
  pad.className = 'sim-finpad';
  pad.tabIndex = 0;
  pad.setAttribute('role', 'application');
  pad.setAttribute('aria-label', 'Grid fin deflection pad. Arrow keys steer, 0 centres.');
  pad.title = 'Drag to deflect. Double-tap to centre.';

  const art = svg('svg', { viewBox: '-60 -60 120 120', 'aria-hidden': 'true' });
  const fins = { top: fin(0, -50, false), bottom: fin(0, 50, false), left: fin(-50, 0, true), right: fin(50, 0, true) };
  art.append(
    // Chamfered field with diagonal lattice: the shape of the hardware it moves.
    svg('path', { class: 'field', d: 'M-33 -40H33L40 -33V33L33 40H-33L-40 33V-33Z' }),
    svg('path', { class: 'lattice', d: 'M-40 -13L-13 -40M-40 13L13 -40M-40 33L33 -40M-27 40L40 -27M0 40L40 0M24 40L40 24M40 -13L13 -40M40 13L-13 -40M40 33L-33 -40M27 40L-40 -27M0 40L-40 0M-24 40L-40 24' }),
    svg('path', { class: 'cross', d: 'M-40 0H40M0 -40V40' }),
    svg('circle', { class: 'hull', r: 11 }),
    ...Object.values(fins).map((item) => item.place),
  );
  const vector = svg('line', { class: 'vector', x1: 0, y1: 0, x2: 0, y2: 0 });
  const knob = svg('g', { class: 'knob' });
  knob.append(svg('circle', { r: 9 }), svg('path', { d: 'M-4 0H4M0 -4V4' }));
  art.append(vector, knob);
  pad.append(art);

  const side = document.createElement('div');
  side.className = 'cr-deck-col sim-fin-side';
  const readout = document.createElement('div');
  readout.className = 'sim-fin-readout';
  const value = (name) => {
    const line = document.createElement('div');
    const label = document.createElement('span');
    label.textContent = name;
    const number = document.createElement('b');
    line.append(label, number);
    readout.append(line);
    return number;
  };
  const pitchOut = value('Pitch');
  const yawOut = value('Yaw');
  const rollOut = value('Roll');

  // The shell's own roll buttons move here and keep their handlers.
  const rollRow = document.createElement('div');
  rollRow.className = 'cr-deck-row';
  const minus = q('.cr-fin-roll-minus');
  const plus = q('.cr-fin-roll-plus');
  const zero = q('.cr-fin-roll-zero');
  minus.textContent = '⟲ Roll';
  plus.textContent = 'Roll ⟳';
  rollRow.append(minus, plus);
  zero.textContent = 'Center';

  const deploy = document.createElement('button');
  deploy.type = 'button';
  deploy.className = 'cr-deck-btn sim-fin-deploy';
  deploy.addEventListener('click', () => q('.cr-fins-toggle').click());
  const lastRow = document.createElement('div');
  lastRow.className = 'cr-deck-row';
  lastRow.append(deploy, zero);
  side.append(readout, rollRow, lastRow);
  body.append(pad, side);

  const rollValue = () => Number.parseFloat(
    (q('.cr-fin-roll-readout')?.textContent ?? '').replace('−', '-').replace(/[^\d.+-]/g, ''),
  ) || 0;

  function sync() {
    const pitch = Number(pitchInput.value) || 0;
    const yaw = Number(yawInput.value) || 0;
    const roll = rollValue();
    const x = (yaw / LIMIT_DEG) * TRAVEL;
    const y = (-pitch / LIMIT_DEG) * TRAVEL;
    knob.setAttribute('transform', `translate(${x} ${y})`);
    vector.setAttribute('x2', String(x));
    vector.setAttribute('y2', String(y));
    fins.left.turn.setAttribute('transform', `rotate(${(pitch + roll) * 1.4})`);
    fins.right.turn.setAttribute('transform', `rotate(${(pitch + roll) * 1.4})`);
    fins.top.turn.setAttribute('transform', `rotate(${(yaw + roll) * 1.4})`);
    fins.bottom.turn.setAttribute('transform', `rotate(${(yaw + roll) * 1.4})`);
    for (const [node, text] of [[pitchOut, signed(pitch)], [yawOut, signed(yaw)], [rollOut, signed(roll)]]) {
      if (node.textContent !== text) node.textContent = text;
    }
    const deployed = Boolean(controller.getUiState().finsDeployed);
    const label = deployed ? 'Stow' : 'Deploy';
    if (deploy.textContent !== label) deploy.textContent = label;
    deploy.setAttribute('aria-pressed', String(deployed));
  }

  function command(pitch, yaw) {
    pitchInput.value = String(clamp(pitch));
    yawInput.value = String(clamp(yaw));
    pitchInput.dispatchEvent(new Event('input', { bubbles: true }));
    yawInput.dispatchEvent(new Event('input', { bubbles: true }));
    sync();
  }
  /** Lets the stock handlers spring the fins back when AUTO-STABLE is on. */
  function release() {
    pitchInput.dispatchEvent(new Event('change', { bubbles: true }));
    yawInput.dispatchEvent(new Event('change', { bubbles: true }));
    sync();
  }

  // Center also zeroes pitch and yaw; the stock handler on this button zeroes roll.
  zero.addEventListener('click', () => { command(0, 0); release(); });

  const fromPointer = (event) => {
    const rect = art.getBoundingClientRect();
    const unit = rect.width / 120;
    const x = (event.clientX - rect.left - rect.width / 2) / unit / TRAVEL;
    const y = (event.clientY - rect.top - rect.height / 2) / unit / TRAVEL;
    command(-y * LIMIT_DEG, x * LIMIT_DEG);
  };
  let active = false;
  let lastTap = { time: -Infinity, x: 0, y: 0 };
  pad.addEventListener('pointerdown', (event) => {
    event.preventDefault();
    const double = event.timeStamp - lastTap.time < DOUBLE_TAP_MS
      && Math.hypot(event.clientX - lastTap.x, event.clientY - lastTap.y) < 24;
    lastTap = { time: double ? -Infinity : event.timeStamp, x: event.clientX, y: event.clientY };
    if (double) {
      command(0, 0);
      release();
      return;
    }
    active = true;
    pad.setPointerCapture(event.pointerId);
    fromPointer(event);
  });
  pad.addEventListener('pointermove', (event) => { if (active) fromPointer(event); });
  const end = () => {
    if (!active) return;
    active = false;
    release();
  };
  pad.addEventListener('pointerup', end);
  pad.addEventListener('pointercancel', end);

  const STEPS = { ArrowUp: [1, 0], ArrowDown: [-1, 0], ArrowLeft: [0, -1], ArrowRight: [0, 1] };
  pad.addEventListener('keydown', (event) => {
    const step = STEPS[event.key];
    if (!step && event.key !== '0' && event.key !== 'Home') return;
    event.preventDefault();
    event.stopPropagation();
    if (step) command(Number(pitchInput.value) + step[0] * 2, Number(yawInput.value) + step[1] * 2);
    else command(0, 0);
  });
  pad.addEventListener('keyup', (event) => { if (STEPS[event.key]) release(); });

  setInterval(() => { if (document.hidden) return; sync(); }, SYNC_MS);
  sync();
}
