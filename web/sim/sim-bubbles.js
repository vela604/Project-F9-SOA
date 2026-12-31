// Telemetry and instruments collapse into round bubbles in the top corners. Each open panel
// carries its own hide button. Telemetry state stays with the shell's (hidden) edge handle.

const REFRESH_MS = 160;

const ICONS = Object.freeze({
  telemetry: '<path d="M3 17l4.5-6 3.5 3.5L15 7l2.5 4H21"/><path d="M3 20.5h18" opacity=".35"/>',
  instruments: '<circle cx="12" cy="12" r="8.5"/><path d="M3.8 12h4.4l1.6 2 2.2-4 2.2 4 1.6-2h4.4"/><path d="M12 3.5v2.6"/>',
});

function bubble(name, label) {
  const node = document.createElement('button');
  node.type = 'button';
  node.className = `sim-bubble ${name}`;
  node.title = label;
  node.setAttribute('aria-label', label);
  node.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICONS[name]}</svg>`;
  return node;
}

function hideButton(label) {
  const node = document.createElement('button');
  node.type = 'button';
  node.className = 'sim-hide';
  node.title = label;
  node.setAttribute('aria-label', label);
  node.innerHTML = '<svg viewBox="0 0 16 16" width="12" height="12" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true"><path d="M3.5 8h9"/></svg>';
  return node;
}

export function mountBubbles({ root, controller, layout }) {
  const q = (selector) => root.querySelector(selector);

  // Telemetry
  const handle = q('.cr-tele-handle');
  const teleBubble = bubble('telemetry', 'Show telemetry');
  const teleHide = hideButton('Hide telemetry');
  q('.cr-tele-head').append(teleHide);
  root.append(teleBubble);
  // Keyboard users keep their place: focus moves between the bubble and the hide button.
  teleBubble.addEventListener('click', (event) => {
    handle.click();
    if (event.detail === 0) teleHide.focus();
  });
  teleHide.addEventListener('click', (event) => {
    handle.click();
    if (event.detail === 0) teleBubble.focus();
  });

  // Instruments
  const pod = q('.cr-instruments');
  const body = q('.cr-inst-body');
  const instBubble = bubble('instruments', 'Show instruments');
  const instHide = hideButton('Hide instruments');
  const head = document.createElement('div');
  head.className = 'sim-pod-head';
  const title = document.createElement('b');
  title.textContent = 'Instruments';
  head.append(title, instHide);
  body.prepend(head);
  // Each dial sits above its own small grid of readings.
  const readings = (selector, name, labels) => {
    const wrap = q(selector);
    const heading = document.createElement('span');
    heading.className = 'sim-gauge-name';
    heading.textContent = name;
    const grid = document.createElement('dl');
    grid.className = 'sim-gauge-grid';
    const values = labels.map((label) => {
      const cell = document.createElement('div');
      const key = document.createElement('dt');
      key.textContent = label;
      const value = document.createElement('dd');
      cell.append(key, value);
      grid.append(cell);
      return value;
    });
    wrap.prepend(heading);
    wrap.append(grid);
    return values;
  };
  const attitude = readings('.cr-att-wrap', 'Attitude', ['Pitch', 'Heading', 'Tilt', 'Roll']);
  const engines = readings('.cr-basal-wrap', 'Propulsion', ['Engines', 'Throttle']);
  root.append(instBubble);

  const setPod = (open) => {
    pod.classList.toggle('sim-inst-min', !open);
    root.classList.toggle('sim-inst-closed', !open);
  };
  instBubble.addEventListener('click', (event) => {
    setPod(true);
    if (event.detail === 0) instHide.focus();
  });
  instHide.addEventListener('click', (event) => {
    setPod(false);
    if (event.detail === 0) instBubble.focus();
  });

  const phone = layout.mode === 'phone';
  setPod(!phone && window.innerWidth >= 1000);
  if (phone && !root.classList.contains('cr-tele-collapsed')) handle.click();

  const refresh = () => {
    if (pod.classList.contains('sim-inst-min')) return;
    try {
      const ext = controller.getExtendedTelemetry();
      const basal = controller.getEngineBasalSnapshot();
      const deg = (value) => (Number.isFinite(value) ? `${value.toFixed(1)}°` : '—');
      const texts = [ext.pitchDeg, ext.headingDeg, ext.tiltFromVerticalDeg, ext.rollDeg].map(deg);
      texts.push(basal.totalCount ? `${basal.ignitedCount}/${basal.totalCount}` : 'none',
        Number.isFinite(ext.throttleAvg) ? `${Math.round(ext.throttleAvg * 100)}%` : '—');
      [...attitude, ...engines].forEach((node, i) => { if (node.textContent !== texts[i]) node.textContent = texts[i]; });
    } catch { /* a readout must never stop the page */ }
  };
  setInterval(() => { if (document.hidden) return; refresh(); }, REFRESH_MS);
  refresh();
}
