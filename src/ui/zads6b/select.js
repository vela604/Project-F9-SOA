/**
 * ZADS-6B pure TelemetrySnapshot -> DisplayModel selector.
 * Zero DOM dependency and zero src/sim/ imports.
 */

const DASH = '—';

function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

export function formatMetric(value, unit, digits = 1) {
  if (value === null || value === undefined || !isFiniteNumber(value)) return DASH;
  const v = value;
  switch (unit) {
    case 'alt':
      if (Math.abs(v) < 1000) return `${Math.round(v)} m`;
      if (Math.abs(v) < 100000) return `${(v / 1000).toFixed(2)} km`;
      return `${(v / 1000).toFixed(1)} km`;
    case 'speed':
      if (Math.abs(v) < 1000) return `${v.toFixed(1)} m/s`;
      return `${(v / 1000).toFixed(2)} km/s`;
    case 'vspeed':
      return `${v >= 0 ? '+' : ''}${v.toFixed(1)} m/s`;
    case 'kpa':
      return `${(v / 1000).toFixed(1)} kPa`;
    case 'mach':
      return `M ${v.toFixed(2)}`;
    case 'g':
      return `${v.toFixed(2)} g`;
    case 'pct':
      return `${Math.round(Math.max(0, Math.min(100, v)))}%`;
    case 'deg':
      return `${Math.round(v)}°`;
    default:
      return unit ? `${v.toFixed(digits)} ${unit}` : v.toFixed(digits);
  }
}

function pad2(n) {
  return String(Math.floor(n)).padStart(2, '0');
}

export function formatMet(seconds) {
  if (!isFiniteNumber(seconds)) return `T+${DASH}`;
  const sign = seconds < 0 ? '-' : '+';
  const total = Math.abs(seconds);
  if (total >= 3600) {
    const hours = Math.floor(total / 3600);
    const minutes = Math.floor((total % 3600) / 60);
    const secs = Math.floor(total % 60);
    return `T${sign}${pad2(hours)}:${pad2(minutes)}:${pad2(secs)}`;
  }
  const minutes = Math.floor(total / 60);
  const secs = total - minutes * 60;
  const whole = Math.floor(secs);
  const tenths = Math.floor((secs - whole) * 10);
  return `T${sign}${pad2(minutes)}:${pad2(whole)}.${tenths}`;
}

export function shortBodyLabel(bodyId, role) {
  const id = String(bodyId ?? '').trim().toLowerCase();
  const r = String(role ?? '').trim().toLowerCase();
  if (!id && !r) return DASH;
  if (id === 'sl-b' || id === 'slb') return 'SL-B';
  if (id === 'sr-b' || id === 'srb') return 'SR-B';
  if (id === 'fairing' || id.includes('fairing') || r === 'fairing') return 'FAIR';
  if (id === 's2' || id.startsWith('s2') || id.includes('s2-skirt') || id.includes(':s2') || r === 'upper') return 'S2';
  if (id === 'f9b5' || r === 'booster' || r === 'stack') return 'S1';
  if (r === 'side-booster') return id.startsWith('sl') ? 'SL-B' : 'SR-B';
  return String(bodyId ?? role).toUpperCase().replace(/\s+/g, '');
}

function heroForPhase(phase, f, status, propPct) {
  const alt = formatMetric(f.alt, 'alt');
  const speed = formatMetric(f.speedInertial, 'speed');
  const vs = formatMetric(f.vVert, 'vspeed');

  if (phase === 'pad') {
    return [
      { id: 'prop', label: 'PROP', value: formatMetric(propPct, 'pct'), alert: false },
      { id: 'hold', label: 'CLAMPS', value: status?.clampsEngaged ? 'LOCKED' : 'FREE', alert: false },
      { id: 'alt', label: 'ALT', value: alt, alert: false },
    ];
  }
  if (phase === 'ascent') {
    return [
      { id: 'alt', label: 'ALT', value: alt, alert: false },
      { id: 'vel', label: 'VEL', value: speed, alert: false },
      { id: 'q', label: 'MAX-Q', value: formatMetric(f.qPa, 'kpa'), alert: (f.qPa ?? 0) > 28000 },
    ];
  }
  if (phase === 'reentry') {
    return [
      { id: 'alt', label: 'ALT', value: alt, alert: false },
      { id: 'mach', label: 'MACH', value: formatMetric(f.mach, 'mach'), alert: false },
      { id: 'g', label: 'G-LOAD', value: formatMetric(f.gLoad, 'g'), alert: (f.gLoad ?? 0) > 4.5 },
    ];
  }
  if (phase === 'landing') {
    return [
      { id: 'alt', label: 'RADAR', value: alt, alert: (f.alt ?? 999) < 100 },
      {
        id: 'vs',
        label: 'V/S',
        value: vs,
        alert: (f.vVert ?? 0) < -40 && (f.alt ?? 999) < 500,
      },
      {
        id: 'vh',
        label: 'DRIFT',
        value: formatMetric(f.vHoriz, 'speed'),
        alert: (f.vHoriz ?? 0) > 5 && (f.alt ?? 999) < 200,
      },
    ];
  }
  if (phase === 'landed' || phase === 'crashed') {
    return [
      {
        id: 'status',
        label: 'STATUS',
        value: phase === 'crashed' ? 'CRASHED' : 'LANDED',
        alert: phase === 'crashed',
      },
      { id: 'alt', label: 'ALT', value: alt, alert: false },
      { id: 'vel', label: 'SPEED', value: speed, alert: false },
    ];
  }
  if (phase === 'coast') {
    return [
      { id: 'alt', label: 'ALT', value: alt, alert: false },
      { id: 'vel', label: 'VEL', value: speed, alert: false },
      { id: 'vs', label: 'V/S', value: vs, alert: false },
    ];
  }
  // Unknown / null phase falls back to the coast layout.
  return [
    { id: 'alt', label: 'ALT', value: alt, alert: false },
    { id: 'vel', label: 'VEL', value: speed, alert: false },
    { id: 'vs', label: 'V/S', value: vs, alert: false },
  ];
}

function tapeModeForPhase(phase) {
  if (phase === 'pad') return 'HDG';
  if (phase === 'ascent') return 'PITCH+HDG';
  if (phase === 'reentry') return 'AOA';
  if (phase === 'landing') return 'DRIFT';
  return 'HDG';
}

function phaseLabelFor(phase, paused) {
  if (paused) return 'PAUSED';
  if (phase === 'pad') return 'PAD';
  if (phase === 'landed') return 'LANDED';
  if (phase === 'crashed') return 'CRASHED';
  return 'FLYING';
}

function toRadiansToDeg(value) {
  return isFiniteNumber(value) ? (value * 180) / Math.PI : null;
}

export function selectDisplayModel(telemetry, { lens = null, sites = [], stale = false } = {}) {
  const controlledId = telemetry?.time?.controlledBodyId ?? null;
  const bodies = Array.isArray(telemetry?.bodies) ? telemetry.bodies : [];
  const f = telemetry?.flight ?? {};
  const status = telemetry?.status ?? null;
  const phase = f.phase ?? null;
  const paused = Boolean(telemetry?.time?.paused);
  const warpRaw = telemetry?.time?.warp;
  const warp = isFiniteNumber(warpRaw) ? warpRaw : 1;

  const siteList = Array.isArray(sites) ? sites : [];
  const rosterBodies = Object.freeze(bodies.map((body) => Object.freeze({
    id: body.id,
    label: shortBodyLabel(body.id, body.role),
    role: body.role ?? 'booster',
    controllable: Boolean(body.controllable),
    isStick: body.id === controlledId,
    isLens: lens?.kind === 'body' && lens?.id === body.id,
    crashed: Boolean(body.crashed),
    altText: formatMetric(body.alt, 'alt'),
  })));

  let viewingLabel;
  if (lens?.kind === 'site') {
    const site = siteList.find((entry) => entry.id === lens.id);
    viewingLabel = site ? (site.label ?? site.name ?? String(site.id)) : String(lens.id ?? DASH).toUpperCase();
  } else {
    viewingLabel = shortBodyLabel(lens?.id ?? controlledId);
  }
  const flyingLabel = controlledId ? shortBodyLabel(controlledId) : DASH;
  const lensDiffersFromStick = Boolean(lens?.id && (lens.kind === 'site' || lens.id !== controlledId));

  let lensControllableBody = null;
  if (lens?.kind === 'body' && lens.id !== controlledId) {
    const body = bodies.find((entry) => entry.id === lens.id);
    lensControllableBody = body?.controllable ? body : null;
  }

  const resources = telemetry?.resources ?? {};
  const loxCap = resources.loxCapKg;
  const rp1Cap = resources.rp1CapKg;
  let propPct = null;
  if (isFiniteNumber(loxCap) && isFiniteNumber(rp1Cap)) {
    const cap = loxCap + rp1Cap;
    if (cap > 0) {
      const lox = isFiniteNumber(resources.loxKg) ? resources.loxKg : 0;
      const rp1 = isFiniteNumber(resources.rp1Kg) ? resources.rp1Kg : 0;
      propPct = ((lox + rp1) / cap) * 100;
    }
  }

  const hero = Object.freeze(heroForPhase(phase, f, status, propPct).map((slot) => Object.freeze(slot)));

  const headingDeg = isFiniteNumber(f.headingRad)
    ? (((f.headingRad * 180) / Math.PI) % 360 + 360) % 360
    : null;
  const pitchLocalDeg = toRadiansToDeg(f.pitchLocalRad);
  const rollLocalDeg = toRadiansToDeg(f.rollLocalRad);

  const crashed = Boolean(status?.crashed ?? phase === 'crashed');
  const crashReason = status?.crashReason ?? null;

  return Object.freeze({
    met: formatMet(telemetry?.time?.met),
    phaseLabel: phaseLabelFor(phase, paused),
    paused,
    stale: Boolean(stale),
    warp,
    flyingLabel,
    viewingLabel,
    lensDiffersFromStick,
    lensControllableBody,
    rosterBodies,
    sites: Object.freeze(siteList.map((site) => Object.freeze({ ...site }))),
    hero,
    headingDeg,
    pitchLocalDeg,
    rollLocalDeg,
    tapeMode: tapeModeForPhase(phase),
    crashed,
    crashReason,
  });
}
